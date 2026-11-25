package com.jinglei.chat.web;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;

import androidx.core.app.NotificationCompat;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

/**
 * P19 后台信使服务：WebView 被系统冻结时，用原生长连接维持 WS，
 * 收到私聊消息即弹系统通知。App 回到前台后由 WebView 接管（避免重复通知）。
 */
public class MessengerService extends Service {
    private static final String TAG = "JingleiMessenger";
    static final String PREFS = "jinglei_messenger";
    static final String PREF_COOKIE = "cookie";
    static final String PREF_SELF_ID = "selfId";
    static final String PREF_CONTACTS = "contacts";
    static final String PREF_ENABLED = "enabled";
    static final String PREF_CLIENT_KEY = "clientKey";
    // P37：服务改为独立进程 :messenger，静态变量不再跨进程共享，前后台状态改存 SharedPreferences。
    static final String PREF_FOREGROUND = "foreground";
    // 跨进程 action：主进程 Activity 通过这些动作通知信使进程同步状态/清通知。
    static final String ACTION_SYNC = "com.jinglei.chat.web.messenger.SYNC";
    static final String ACTION_CLEAR_CALL = "com.jinglei.chat.web.messenger.CLEAR_CALL";
    static final String ACTION_ALARM = "com.jinglei.chat.web.messenger.ALARM";
    static final String ACTION_STATUS = "com.jinglei.chat.web.messenger.STATUS";
    static final String ACTION_RESTART = "com.jinglei.chat.web.messenger.RESTART";
    static final String EXTRA_FOREGROUND = "foreground";
    private static final long ALARM_INTERVAL_MS = 15_000L;

    // P38：保活自检状态快照。独立进程下主进程无法读静态变量，信使进程把关键状态
    // 原子写入该文件，插件同步读取即可判断「服务是否运行 / 链路是否假存活」。
    // 用临时文件 + rename 保证主进程不会读到写了一半的 JSON。
    static final String STATUS_FILE = "jinglei_keepalive_status.json";

    // P27 用 _min、P37c 换回无后缀新 ID（Android 不允许直接改已有通道的重要级别，必须换 ID）
    private static final String SVC_CHANNEL = "jinglei_messenger_svc_low";
    private static final String MSG_CHANNEL = "jinglei_messages";
    private static final int SVC_NOTIF_ID = 1001;

    /** 服务是否正在运行。 */
    static volatile boolean running = false;
    /** 当前来电通知 id，主叫取消或回到前台时清除。 */
    static volatile int activeCallId = 0;

    private OkHttpClient client;
    private WebSocket ws;
    // 每次 connect 递增：旧 WS 的 onClosed/onFailure 不得再触发重连，
    // 否则 startMessenger 被重复调用时会形成"建连-关闭-重连"风暴，打断振铃中的来电。
    private int wsGeneration = 0;
    private static volatile WebSocket activeWs = null;
    private PowerManager.WakeLock wakeLock;
    private long reconnectDelay = 2000L;
    /** P37c：最后一次收到服务端 bg-state-ack 的时间，用于判断连接真实存活。 */
    private static volatile long lastAckAt = 0L;
    /** 最近一次 WS 成功建连的时间，用于区分「从未连上」和「连上后假死」。 */
    private static volatile long lastConnectedAt = 0L;
    private static volatile long lastWriteAt = 0L;
    private static volatile boolean reconnectPending = false;
    private static volatile int lastWsCode = 0;
    private static volatile String lastWsError = "";
    private final android.os.Handler handler = new android.os.Handler(android.os.Looper.getMainLooper());
    private final Runnable heartbeat = new Runnable() {
        @Override public void run() {
            sendBgState(ws);
            writeStatusSnapshot(false);
            // P36：缩短兜底心跳到 10s。onPause/onResume 已即时同步，这里主要防止
            // 某些 ROM 丢掉单次消息后状态长期滞留，仍能快速恢复到权威值。
            handler.postDelayed(this, 10_000L);
        }
    };

    /** P37：App 是否在前台——独立进程下以主进程写入的 SharedPreferences 为准。 */
    private boolean appInForeground() {
        return prefs().getBoolean(PREF_FOREGROUND, true);
    }

    /** P26：把 Activity 生命周期判定出的前后台状态同步给服务端，避免误振铃休眠的 WebView。 */
    private void sendBgState(WebSocket socket) {
        if (socket == null) return;
        try {
            socket.send("{\"type\":\"bg-state\",\"foreground\":" + appInForeground() + "}");
        } catch (Exception ignored) {}
    }

    /**
     * P37：主进程（Activity）跨进程请求同步状态。独立进程下静态方法调用只作用于调用方，
     * 必须 startService 带 extra 把动作送到 :messenger 进程执行。
     */
    static void syncForeground(Context ctx, boolean foreground) {
        Intent i = new Intent(ctx, MessengerService.class).setAction(ACTION_SYNC)
            .putExtra(EXTRA_FOREGROUND, foreground);
        startSafely(ctx, i);
    }

    static void clearCallNotification(Context ctx) {
        Intent i = new Intent(ctx, MessengerService.class).setAction(ACTION_CLEAR_CALL);
        startSafely(ctx, i);
    }

    private static void startSafely(Context ctx, Intent i) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i);
            else ctx.startService(i);
        } catch (Exception ignored) {
            try { ctx.startService(i); } catch (Exception ignored2) {}
        }
    }

    /** P38：请求信使进程立即重建 WS（设置页自检「修复」按钮）。 */
    static void restart(Context ctx) {
        Intent i = new Intent(ctx, MessengerService.class).setAction(ACTION_RESTART);
        startSafely(ctx, i);
    }

    /**
     * P38：信使进程把当前关键状态原子写入文件，供主进程插件读取。
     * 含写入时刻 lastWriteAt——主进程据此判断进程是否被 ROM 冻结（心跳停摆）。
     */
    private void writeStatusSnapshot(boolean force) {
        long now = System.currentTimeMillis();
        // 心跳每 10s 一次，非强制写入超过 5s 内跳过，避免频繁 IO
        if (!force && now - lastWriteAt < 5_000L) return;
        lastWriteAt = now;
        JSONObject s = new JSONObject();
        try {
            s.put("version", 1);
            s.put("enabled", prefs().getBoolean(PREF_ENABLED, false));
            s.put("foreground", appInForeground());
            s.put("wsConnected", activeWs != null && !reconnectPending);
            s.put("lastAckAt", lastAckAt);
            s.put("lastConnectedAt", lastConnectedAt);
            s.put("lastWriteAt", lastWriteAt);
            s.put("lastWsCode", lastWsCode);
            s.put("lastWsError", lastWsError == null ? "" : lastWsError);
        } catch (Exception ignored) { return; }
        File dir = getFilesDir();
        File tmp = new File(dir, STATUS_FILE + ".tmp");
        File dst = new File(dir, STATUS_FILE);
        try (FileOutputStream out = new FileOutputStream(tmp, false)) {
            out.write(s.toString().getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) { return; }
        //noinspection ResultOfMethodCallIgnored
        tmp.renameTo(dst);
    }

    /**
     * P38：任意进程读取状态快照。文件不存在/损坏时返回带 enabled=false 的空壳，
     * 让插件能区分「从未启动」和「已启动但状态陈旧」。
     */
    static JSONObject readStatus(Context ctx) {
        JSONObject empty = new JSONObject();
        try {
            empty.put("version", 1);
            empty.put("enabled", ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(PREF_ENABLED, false));
            empty.put("exists", false);
        } catch (Exception ignored) {}
        File f = new File(ctx.getFilesDir(), STATUS_FILE);
        if (!f.exists()) return empty;
        try {
            byte[] buf = new byte[(int) Math.min(f.length(), 64 * 1024L)];
            java.io.FileInputStream in = new java.io.FileInputStream(f);
            int n = in.read(buf);
            in.close();
            JSONObject s = new JSONObject(new String(buf, 0, Math.max(0, n), StandardCharsets.UTF_8));
            s.put("exists", true);
            return s;
        } catch (Exception ignored) { return empty; }
    }
    private final Runnable reconnect = new Runnable() {
        @Override public void run() { connect(); }
    };

    /**
     * P37c：系统闹钟兜底。国产 ROM 会冻结前台服务进程（含独立进程），导致 WS 断线后
     * Handler 的延时任务停摆、几十秒才重连。AlarmManager 由系统调度，能唤醒冻结进程，
     * 每 15s 检查一次：WS 断开就重连，在线就补发心跳——这是"退后台一直能打通"的硬保险。
     */
    public static class AlarmReceiver extends BroadcastReceiver {
        @Override public void onReceive(Context context, Intent intent) {
            if (intent == null || !ACTION_ALARM.equals(intent.getAction())) return;
            SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            if (!sp.getBoolean(PREF_ENABLED, false)) return;
            // 让服务进程起来并处理 ALARM（onStartCommand 里检查 WS 状态）
            Intent svc = new Intent(context, MessengerService.class).setAction(ACTION_ALARM);
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(svc);
                else context.startService(svc);
            } catch (Exception ignored) {}
        }
    }

    private PendingIntent alarmPendingIntent() {
        Intent i = new Intent(this, AlarmReceiver.class).setAction(ACTION_ALARM);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getBroadcast(this, 0, i, flags);
    }

    private void scheduleAlarm() {
        AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        PendingIntent pi = alarmPendingIntent();
        long next = SystemClock.elapsedRealtime() + ALARM_INTERVAL_MS;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, next, pi);
            } else {
                am.setExact(AlarmManager.ELAPSED_REALTIME_WAKEUP, next, pi);
            }
        } catch (Exception ignored) {}
    }

    @Override public void onCreate() {
        super.onCreate();
        createChannels();
        client = new OkHttpClient.Builder()
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .pingInterval(25, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build();
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "jinglei:messenger");
            try { wakeLock.acquire(); } catch (Exception ignored) {}
        }
        running = true;
        startForeground(SVC_NOTIF_ID, serviceNotification());
        handler.post(heartbeat);
        scheduleAlarm();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        // P37：处理来自主进程的跨进程动作。这些 startService 也会走到这里，
        // 不能每次都 connect()（否则打断 WS），只有真正需要建连时才 connect。
        if (intent != null && ACTION_SYNC.equals(intent.getAction())) {
            boolean foreground = intent.getBooleanExtra(EXTRA_FOREGROUND, true);
            prefs().edit().putBoolean(PREF_FOREGROUND, foreground).apply();
            sendBgState(ws);
            return START_STICKY;
        }
        if (intent != null && ACTION_CLEAR_CALL.equals(intent.getAction())) {
            clearCallNotificationLocked();
            return START_STICKY;
        }
        if (intent != null && ACTION_ALARM.equals(intent.getAction())) {
            // 闹钟唤醒：用 bg-state 探活。服务端会回 bg-state-ack；若距上次 ack 已超过
            // 25s，说明连接是"假存活"（ROM 冻结丢了 onClosed 回调），立即重建。
            // 只有真正死链才重连，避免每 15s 无条件重连打断正在振铃的来电。
            scheduleAlarm();
            long idle = System.currentTimeMillis() - lastAckAt;
            if (idle > 25_000L || activeWs == null) {
                reconnectDelay = 2000L;
                connect();
            } else {
                sendBgState(activeWs);
            }
            writeStatusSnapshot(true);
            return START_STICKY;
        }
        if (intent != null && ACTION_RESTART.equals(intent.getAction())) {
            // 设置页「立即修复」：强制重建连接并刷新快照，清掉假存活状态。
            reconnectDelay = 2000L;
            lastAckAt = 0L;
            connect();
            writeStatusSnapshot(true);
            return START_STICKY;
        }
        if (intent != null && ACTION_STATUS.equals(intent.getAction())) {
            // 保活自检触发时主动刷新一次，避免读到超过 5s 的旧快照。
            writeStatusSnapshot(true);
            return START_STICKY;
        }
        connect();
        scheduleAlarm();
        writeStatusSnapshot(true);
        return START_STICKY;
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public void onDestroy() {
        running = false;
        handler.removeCallbacks(heartbeat);
        handler.removeCallbacks(reconnect);
        if (ws != null) { try { ws.close(1000, "bye"); } catch (Exception ignored) {} }
        activeWs = null;
        reconnectPending = false;
        writeStatusSnapshot(true);
        if (wakeLock != null && wakeLock.isHeld()) { try { wakeLock.release(); } catch (Exception ignored) {} }
        super.onDestroy();
    }

    private void createChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        // P27：降到 MIN 后 vivo 会把"只有静默通知的前台服务"连同进程一起冻结（mIsFrozen），
        // 导致 WS 断线后 20-30s 才重连（退后台几秒后打不通）。P37c：提升到 LOW，
        // 让 ROM 认定为真前台服务而不冻结——这是"后台一直能打通"的必要代价。
        try { manager.deleteNotificationChannel("jinglei_messenger_svc"); } catch (Exception ignored) {}
        try { manager.deleteNotificationChannel("jinglei_messenger_svc_min"); } catch (Exception ignored) {}
        NotificationChannel svc = new NotificationChannel(SVC_CHANNEL, "后台消息守护", NotificationManager.IMPORTANCE_LOW);
        svc.setDescription("保持消息实时可达，来电可正常接入");
        manager.createNotificationChannel(svc);
        NotificationChannel msg = new NotificationChannel(MSG_CHANNEL, "静雷聊天消息", NotificationManager.IMPORTANCE_HIGH);
        msg.setDescription("新消息、好友申请与来电提醒");
        msg.enableVibration(true);
        manager.createNotificationChannel(msg);
    }

    private Notification serviceNotification() {
        Intent open = new Intent(this, MainActivity.class);
        open.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 2, open, flags);
        return new NotificationCompat.Builder(this, SVC_CHANNEL)
            .setSmallIcon(android.R.drawable.ic_dialog_email)
            .setContentTitle("静雷聊天")
            .setContentText("消息守护运行中")
            .setContentIntent(pi)
            .setOngoing(true)
            .setShowWhen(false)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .build();
    }

    private SharedPreferences prefs() { return getSharedPreferences(PREFS, Context.MODE_PRIVATE); }

    private void connect() {
        SharedPreferences sp = prefs();
        String cookie = sp.getString(PREF_COOKIE, "");
        if (cookie == null || cookie.isEmpty()) return;
        // P22：?notify=1 告诉服务端这条 WS 是原生后台信使；P26：补上 WebView 的终端 key，
        // 无普通终端在线时可代收来电提醒，并在用户回到前台后把来电转交 WebView。
        String url = "wss://trimdata.cn:2006/ws?notify=1";
        String key = sp.getString(PREF_CLIENT_KEY, "");
        if (key != null && !key.isEmpty()) {
            try { url += "&k=" + URLEncoder.encode(key, "UTF-8"); } catch (Exception ignored) {}
        }
        Request req = new Request.Builder()
            .url(url)
            .addHeader("Cookie", cookie)
            .addHeader("Origin", "https://trimdata.cn:2006")
            .build();
        final int generation = ++wsGeneration;
        if (ws != null) { try { ws.close(1000, "reconnect"); } catch (Exception ignored) {} }
        activeWs = ws = client.newWebSocket(req, new WebSocketListener() {
            @Override public void onOpen(WebSocket webSocket, Response response) {
                if (generation != wsGeneration) return;
                Log.d(TAG, "WS connected");
                reconnectDelay = 2000L;
                reconnectPending = false;
                lastAckAt = System.currentTimeMillis();
                lastConnectedAt = lastAckAt;
                lastWsCode = 0;
                lastWsError = "";
                sendBgState(webSocket);
                writeStatusSnapshot(true);
            }
            @Override public void onMessage(WebSocket webSocket, String text) {
                if (generation != wsGeneration) return;
                try { handleMessage(text); } catch (Exception e) { Log.w(TAG, "msg error", e); }
            }
            @Override public void onMessage(WebSocket webSocket, ByteString bytes) { /* 忽略二进制 */ }
            @Override public void onFailure(WebSocket webSocket, Throwable t, Response response) {
                if (generation != wsGeneration) return;
                String err = t == null ? "" : String.valueOf(t.getMessage());
                Log.w(TAG, "WS failure: " + err);
                lastWsCode = response == null ? -1 : response.code();
                lastWsError = err.isEmpty() ? "网络中断" : err;
                scheduleReconnect();
            }
            @Override public void onClosed(WebSocket webSocket, int code, String reason) {
                if (generation != wsGeneration) return;
                lastWsCode = code;
                lastWsError = reason == null ? "" : reason;
                scheduleReconnect();
            }
        });
    }

    private void scheduleReconnect() {
        handler.removeCallbacks(reconnect);
        reconnectPending = true;
        writeStatusSnapshot(true);
        // P37b：退避上限从 60s 降到 5s。国产 ROM 会让 WS 每 10-20s 波动断一次，
        // 若退避到 60s，断开后的长时间空窗会让主叫误判「对方不在线」（等几秒就打不通）。
        // 短间隔重连 + wsGeneration 防重复，既能快速恢复又不会造成连接风暴。
        handler.postDelayed(reconnect, reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, 5_000L);
    }

    private void handleMessage(String text) {
        JSONObject msg;
        try { msg = new JSONObject(text); } catch (Exception e) { return; }
        String type = msg.optString("type");
        if ("bg-state-ack".equals(type)) {
            lastAckAt = System.currentTimeMillis();
            return;
        }
        if ("incoming".equals(type)) {
            // P26：普通终端全部离线时，服务端把来电送到这条后台信使。
            showCallNotification(
                msg.optString("callId", ""),
                msg.optInt("fromUserId", 0),
                msg.optBoolean("video", false)
            );
            return;
        }
        if ("hangup".equals(type) || "rejected".equals(type)) {
            clearCallNotificationLocked();
            return;
        }
        if (!"dm-message".equals(type)) return;
        // 服务端 reply 结构：{ type, scope, peerId, message:{ senderId, content, kind, ack, ... } }
        JSONObject message = msg.optJSONObject("message");
        if (message == null) return;
        // 自己发的回执（ack）不弹
        if (message.optBoolean("ack", false)) return;
        int selfId = prefs().getInt(PREF_SELF_ID, 0);
        int senderId = message.optInt("senderId", msg.optInt("peerId", 0));
        if (selfId != 0 && senderId == selfId) return;
        // 前台由 WebView 弹通知，原生跳过
        if (appInForeground()) return;
        String content = message.optString("content", "");
        String kind = message.optString("kind", "text");
        String body = "image".equals(kind) ? "[图片]" : "file".equals(kind) ? "[文件]" : content;
        if (body.length() > 80) body = body.substring(0, 80);
        String name = contactName(senderId);
        showMessageNotification(name, body, senderId);
    }

    /** P26：后台来电提醒——点击回前台，由 WebView 接回振铃并接听。 */
    private void showCallNotification(String callId, int fromUserId, boolean video) {
        String name = contactName(fromUserId);
        String title = video ? name + " 视频通话" : name + " 语音通话";
        String body = "点击打开并接听";
        String tag = "jinglei-call-" + callId;
        int id = 3000 + Math.abs(callId.hashCode()) % 100000;

        Intent open = new Intent(this, MainActivity.class);
        // P27：来电通知直接把 App 拉到前台，让 WebView 的接听弹窗像微信一样自动出现；
        // 用户不必先展开通知栏再点一下（那几秒足够主叫超时判离线）。
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        open.putExtra("jinglei_notification", true);
        open.putExtra("jinglei_title", title);
        open.putExtra("jinglei_body", body);
        open.putExtra("jinglei_tag", tag);
        open.putExtra("jinglei_call", true);
        open.putExtra("jinglei_call_id", callId);
        open.putExtra("jinglei_from_id", fromUserId);
        open.putExtra("jinglei_video", video);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, id, open, flags);

        Notification n = new NotificationCompat.Builder(this, MSG_CHANNEL)
            .setSmallIcon(android.R.drawable.ic_dialog_email)
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .setFullScreenIntent(pi, true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .build();
        try {
            ((NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE)).notify(tag, id, n);
            activeCallId = id;
        } catch (SecurityException ignored) {}
    }

    /** 主叫取消或 App 回到前台时，移除后台来电通知（信使进程内部直接调用）。 */
    private void clearCallNotificationLocked() {
        int id = activeCallId;
        if (id == 0) return;
        activeCallId = 0;
        try {
            ((NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE)).cancel(id);
        } catch (Exception ignored) {}
    }

    private String contactName(int senderId) {
        try {
            JSONObject contacts = new JSONObject(prefs().getString(PREF_CONTACTS, "{}"));
            String n = contacts.optString(String.valueOf(senderId), "");
            if (!n.isEmpty()) return n;
        } catch (Exception ignored) {}
        return "新消息";
    }

    private void showMessageNotification(String title, String body, int senderId) {
        Intent open = new Intent(this, MainActivity.class);
        open.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        open.putExtra("jinglei_notification", true);
        open.putExtra("jinglei_title", title);
        open.putExtra("jinglei_body", body);
        open.putExtra("jinglei_tag", "jinglei-dm-" + senderId);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 1000 + senderId, open, flags);
        Notification n = new NotificationCompat.Builder(this, MSG_CHANNEL)
            .setSmallIcon(android.R.drawable.ic_dialog_email)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setContentIntent(pi)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .build();
        try {
            ((NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE))
                .notify("jinglei-dm-" + senderId, 2000 + senderId, n);
        } catch (SecurityException ignored) {}
    }

    /** 由插件调用：保存配置并启动服务。配置未变时绝不重建 WS，否则会打断代振铃中的来电。 */
    static void start(Context ctx, String cookie, int selfId, String contacts, String clientKey) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String key = clientKey == null ? "" : clientKey;
        boolean sameConnection = running
            && cookie.equals(sp.getString(PREF_COOKIE, ""))
            && selfId == sp.getInt(PREF_SELF_ID, 0)
            && key.equals(sp.getString(PREF_CLIENT_KEY, ""));
        sp.edit().putString(PREF_COOKIE, cookie).putInt(PREF_SELF_ID, selfId)
            .putString(PREF_CONTACTS, contacts).putString(PREF_CLIENT_KEY, key)
            .putBoolean(PREF_ENABLED, true).apply();
        if (sameConnection) {
            Log.d(TAG, "startMessenger: 配置未变，复用现有 WS");
            return;
        }
        Intent i = new Intent(ctx, MessengerService.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i);
        else ctx.startService(i);
    }

    static void stop(Context ctx) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(PREF_ENABLED, false).apply();
        ctx.stopService(new Intent(ctx, MessengerService.class));
    }
}
