package com.jinglei.chat.web;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

import androidx.core.app.NotificationCompat;

import org.json.JSONObject;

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
    private static final String PREFS = "jinglei_messenger";
    static final String PREF_COOKIE = "cookie";
    static final String PREF_SELF_ID = "selfId";
    static final String PREF_CONTACTS = "contacts";
    static final String PREF_ENABLED = "enabled";

    private static final String SVC_CHANNEL = "jinglei_messenger_svc";
    private static final String MSG_CHANNEL = "jinglei_messages";
    private static final int SVC_NOTIF_ID = 1001;

    /** App 是否在前台：前台时原生不弹通知，交给 WebView。 */
    static volatile boolean appInForeground = true;
    /** 服务是否正在运行。 */
    static volatile boolean running = false;

    private OkHttpClient client;
    private WebSocket ws;
    private PowerManager.WakeLock wakeLock;
    private long reconnectDelay = 2000L;
    private final android.os.Handler handler = new android.os.Handler(android.os.Looper.getMainLooper());
    private final Runnable heartbeat = new Runnable() {
        @Override public void run() {
            if (ws != null) {
                try { ws.send("{\"type\":\"ping\"}"); } catch (Exception ignored) {}
            }
            handler.postDelayed(this, 25_000L);
        }
    };
    private final Runnable reconnect = new Runnable() {
        @Override public void run() { connect(); }
    };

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
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        connect();
        return START_STICKY;
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public void onDestroy() {
        running = false;
        handler.removeCallbacks(heartbeat);
        handler.removeCallbacks(reconnect);
        if (ws != null) { try { ws.close(1000, "bye"); } catch (Exception ignored) {} }
        if (wakeLock != null && wakeLock.isHeld()) { try { wakeLock.release(); } catch (Exception ignored) {} }
        super.onDestroy();
    }

    private void createChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        NotificationChannel svc = new NotificationChannel(SVC_CHANNEL, "后台消息守护", NotificationManager.IMPORTANCE_LOW);
        svc.setDescription("保持消息实时可达");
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
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build();
    }

    private SharedPreferences prefs() { return getSharedPreferences(PREFS, Context.MODE_PRIVATE); }

    private void connect() {
        SharedPreferences sp = prefs();
        String cookie = sp.getString(PREF_COOKIE, "");
        if (cookie == null || cookie.isEmpty()) return;
        // P22：?notify=1 告诉服务端这条 WS 仅用于接收私聊消息弹通知，
        // 不参与视频/语音通话路由（本服务只解析 dm-message，无法处理通话信令）。
        String url = "wss://trimdata.cn:2006/ws?notify=1";
        Request req = new Request.Builder()
            .url(url)
            .addHeader("Cookie", cookie)
            .addHeader("Origin", "https://trimdata.cn:2006")
            .build();
        if (ws != null) { try { ws.close(1000, "reconnect"); } catch (Exception ignored) {} }
        ws = client.newWebSocket(req, new WebSocketListener() {
            @Override public void onOpen(WebSocket webSocket, Response response) {
                Log.d(TAG, "WS connected");
                reconnectDelay = 2000L;
            }
            @Override public void onMessage(WebSocket webSocket, String text) {
                try { handleMessage(text); } catch (Exception e) { Log.w(TAG, "msg error", e); }
            }
            @Override public void onMessage(WebSocket webSocket, ByteString bytes) { /* 忽略二进制 */ }
            @Override public void onFailure(WebSocket webSocket, Throwable t, Response response) {
                Log.w(TAG, "WS failure: " + (t == null ? "" : t.getMessage()));
                scheduleReconnect();
            }
            @Override public void onClosed(WebSocket webSocket, int code, String reason) {
                scheduleReconnect();
            }
        });
    }

    private void scheduleReconnect() {
        handler.removeCallbacks(reconnect);
        handler.postDelayed(reconnect, reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, 60_000L);
    }

    private void handleMessage(String text) {
        JSONObject msg;
        try { msg = new JSONObject(text); } catch (Exception e) { return; }
        String type = msg.optString("type");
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
        if (appInForeground) return;
        String content = message.optString("content", "");
        String kind = message.optString("kind", "text");
        String body = "image".equals(kind) ? "[图片]" : "file".equals(kind) ? "[文件]" : content;
        if (body.length() > 80) body = body.substring(0, 80);
        String name = contactName(senderId);
        showMessageNotification(name, body, senderId);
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

    /** 由插件调用：保存配置并启动服务。 */
    static void start(Context ctx, String cookie, int selfId, String contacts) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        sp.edit().putString(PREF_COOKIE, cookie).putInt(PREF_SELF_ID, selfId)
            .putString(PREF_CONTACTS, contacts).putBoolean(PREF_ENABLED, true).apply();
        Intent i = new Intent(ctx, MessengerService.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i);
        else ctx.startService(i);
    }

    static void stop(Context ctx) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(PREF_ENABLED, false).apply();
        ctx.stopService(new Intent(ctx, MessengerService.class));
    }
}
