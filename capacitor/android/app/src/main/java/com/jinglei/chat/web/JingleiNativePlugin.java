package com.jinglei.chat.web;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import java.io.File;

/**
 * 静雷聊天原生增强插件。
 * 只提供 Web API 做不到或体验差距大的能力；业务功能仍全部跑在线上 Web 端。
 */
@CapacitorPlugin(
    name = "JingleiNative",
    permissions = {
        @Permission(alias = "camera", strings = { Manifest.permission.CAMERA }),
        @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO }),
        @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
    }
)
public class JingleiNativePlugin extends Plugin {

    private static final String CHANNEL_ID = "jinglei_messages";
    private static final String CHANNEL_NAME = "静雷聊天消息";

    @Override
    public void load() {
        createChannel();
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = (NotificationManager) getContext().getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            CHANNEL_NAME,
            NotificationManager.IMPORTANCE_HIGH
        );
        channel.setDescription("新消息、好友申请与来电提醒");
        channel.enableVibration(true);
        manager.createNotificationChannel(channel);
    }

    @PluginMethod
    public void getInfo(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("platform", "android");
        ret.put("appId", getContext().getPackageName());
        ret.put("sdk", Build.VERSION.SDK_INT);
        ret.put("channel", CHANNEL_ID);
        call.resolve(ret);
    }

    /**
     * P27：返回真实系统栏高度（CSS px）。Android 16 edge-to-edge 下
     * WebView 的 env(safe-area-inset-*) 在部分机型（vivo）恒为 0，必须原生兜底。
     */
    @PluginMethod
    public void getSafeInsets(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("top", pxToDp(dimenPixelSize("status_bar_height")));
        ret.put("bottom", pxToDp(dimenPixelSize("navigation_bar_height")));
        call.resolve(ret);
    }

    private int dimenPixelSize(String name) {
        int id = getContext().getResources().getIdentifier(name, "dimen", "android");
        return id > 0 ? getContext().getResources().getDimensionPixelSize(id) : 0;
    }

    private double pxToDp(int px) {
        return px / getContext().getResources().getDisplayMetrics().density;
    }

    /** Capacitor 内置 checkPermissions 的别名，方便 JS 侧统一调用。 */
    @PluginMethod
    public void getPermissions(PluginCall call) {
        checkPermissions(call);
    }

    /** 请求摄像头、麦克风和通知权限；WebRTC 的 WebView 授权仍由原生 ChromeClient 处理。 */
    @PluginMethod
    public void requestPermissions(PluginCall call) {
        super.requestPermissions(call);
    }

    /** 系统级消息通知（应用退到后台 / 锁屏时仍可见），返回是否成功发出。 */
    @PluginMethod
    public void notify(PluginCall call) {
        String title = call.getString("title", "静雷聊天");
        String body = call.getString("body", "");
        String tag = call.getString("tag", "jinglei-chat");
        int id = call.getInt("id", (int) (System.currentTimeMillis() % 2000000000L));

        Intent intent = new Intent(getContext(), MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        intent.putExtra("jinglei_notification", true);
        intent.putExtra("jinglei_title", title);
        intent.putExtra("jinglei_body", body);
        intent.putExtra("jinglei_tag", tag);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pending = PendingIntent.getActivity(getContext(), id, intent, flags);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(getContext(), CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_dialog_email)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setContentIntent(pending)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE);

        try {
            NotificationManagerCompat.from(getContext()).notify(tag, id, builder.build());
            JSObject ret = new JSObject();
            ret.put("shown", true);
            call.resolve(ret);
        } catch (SecurityException ex) {
            call.reject("通知权限未授予", ex);
        }
    }

    @PluginMethod
    public void bringToFront(PluginCall call) {
        Intent intent = new Intent(getContext(), MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        getContext().startActivity(intent);
        call.resolve();
    }

    /** P19：启动后台信使服务（WebView 冻结时仍能收消息弹通知）。 */
    @PluginMethod
    public void startMessenger(PluginCall call) {
        String cookie = call.getString("cookie", "");
        int selfId = call.getInt("selfId", 0);
        String contacts = call.getString("contacts", "{}");
        String clientKey = call.getString("clientKey", "");
        try {
            MessengerService.start(getContext(), cookie, selfId, contacts, clientKey);
            JSObject ret = new JSObject();
            ret.put("started", true);
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("启动后台信使失败", ex);
        }
    }

    @PluginMethod
    public void stopMessenger(PluginCall call) {
        try { MessengerService.stop(getContext()); call.resolve(); }
        catch (Exception ex) { call.reject("停止后台信使失败", ex); }
    }

    /** 同步 App 前后台：前台时原生不弹通知，避免与 WebView 重复。 */
    @PluginMethod
    public void setAppForeground(PluginCall call) {
        // P36：WebView 的 visibilitychange 在 vivo 等 ROM 上会在冻结前误报 visible=true，
        // 旧逻辑据此把 appInForeground 改回 true，服务端随之认为终端在前台，
        // 后台信使不再代振铃——表现为「退后台几秒后呼叫说对方离线」。
        // 前后台状态只由 MainActivity.onPause/onResume 权威维护，忽略 JS 建议值。
        call.resolve();
    }

    /** 清理本地缓存目录（聊天记录与文件由 Web 层 IndexedDB 自行清理）。 */
    @PluginMethod
    public void clearCache(PluginCall call) {
        deleteRecursively(new File(getContext().getExternalFilesDir(android.os.Environment.DIRECTORY_DOCUMENTS), "JingleiChat"));
        deleteRecursively(new File(getContext().getFilesDir(), "JingleiChat"));
        call.resolve();
    }

    private static void deleteRecursively(File file) {
        if (file == null || !file.exists()) return;
        File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteRecursively(child);
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }
}
