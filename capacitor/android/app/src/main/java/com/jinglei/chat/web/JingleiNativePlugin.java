package com.jinglei.chat.web;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.media.MediaScannerConnection;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.PowerManager;
import android.provider.MediaStore;
import android.provider.Settings;
import android.webkit.CookieManager;
import android.widget.Toast;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import org.json.JSONObject;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Locale;
import java.util.concurrent.Executors;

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

    /**
     * P38：后台保活自检。读取信使进程写入的状态快照，并结合系统设置判断
     * 「为什么退后台后打不通」——电池优化白名单、通知权限、进程是否被冻结、
     * 链路是否假存活。返回给设置页展示，用户可据此一键跳转厂商设置。
     */
    @PluginMethod
    public void getKeepAliveStatus(PluginCall call) {
        JSObject ret = new JSObject();
        try {
            JSONObject s = MessengerService.readStatus(getContext());
            long now = System.currentTimeMillis();
            boolean enabled = s.optBoolean("enabled", false);
            boolean exists = s.optBoolean("exists", false);
            long lastWriteAt = s.optLong("lastWriteAt", 0L);
            long lastAckAt = s.optLong("lastAckAt", 0L);
            long lastConnectedAt = s.optLong("lastConnectedAt", 0L);
            boolean wsConnected = s.optBoolean("wsConnected", false);
            boolean foreground = s.optBoolean("foreground", true);
            int lastWsCode = s.optInt("lastWsCode", 0);
            String lastWsError = s.optString("lastWsError", "");
            long writeAge = lastWriteAt > 0 ? now - lastWriteAt : -1L;
            long ackAge = lastAckAt > 0 ? now - lastAckAt : -1L;

            String pkg = getContext().getPackageName();
            PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
            boolean batteryIgnored = pm != null && pm.isIgnoringBatteryOptimizations(pkg);
            boolean notificationsOn = NotificationManagerCompat.from(getContext()).areNotificationsEnabled();

            ret.put("enabled", enabled);
            ret.put("exists", exists);
            ret.put("wsConnected", wsConnected);
            ret.put("foreground", foreground);
            ret.put("batteryIgnored", batteryIgnored);
            ret.put("notificationsOn", notificationsOn);
            ret.put("writeAgeMs", writeAge);
            ret.put("ackAgeMs", ackAge);
            ret.put("lastConnectedAt", lastConnectedAt);
            ret.put("lastWsCode", lastWsCode);
            ret.put("lastWsError", lastWsError);

            StringBuilder issues = new StringBuilder();
            String level = "ok";
            if (!enabled) {
                issues.append("后台守护已关闭；开启后才能保活长连接。\n");
                level = "bad";
            } else if (!exists || writeAge < 0 || writeAge > 30_000L) {
                issues.append("守护进程未运行或已被系统冻结（超过 30 秒无心跳）。\n");
                level = "bad";
            } else if (!wsConnected) {
                issues.append("长连接断开，正在自动重连；请检查网络。\n");
                if (!"bad".equals(level)) level = "warn";
            } else if (ackAge > 30_000L) {
                issues.append("长连接处于假存活：已建的 WS 收不到服务端应答。\n");
                if (!"bad".equals(level)) level = "warn";
            }
            if (!batteryIgnored) {
                issues.append("未加入电池优化白名单，系统可能冻结后台连接（vivo 需在「后台耗电管理」中选允许）。\n");
                if (!"bad".equals(level)) level = "warn";
            }
            if (!notificationsOn) {
                issues.append("系统通知被关闭，后台来电不会弹出提醒。\n");
                if (!"bad".equals(level)) level = "warn";
            }
            if (issues.length() == 0) issues.append("后台保活正常：长连接在线，权限齐备。");
            ret.put("issues", issues.toString().trim());
            ret.put("level", level);

            ret.put("manufacturer", android.os.Build.MANUFACTURER);
            ret.put("guide", vendorGuide());
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("读取保活状态失败", ex);
        }
    }

    /** 按机型给出厂商设置路径；不依赖第三方，随系统 locale 取品牌名。 */
    private String vendorGuide() {
        String brand = (android.os.Build.MANUFACTURER + " " + android.os.Build.BRAND).toLowerCase(Locale.ROOT);
        if (brand.contains("vivo") || brand.contains("iqoo")) {
            return "vivo/iQOO：设置 → 应用 → 应用管理 → 静雷聊天 → 电量 → 后台耗电管理 → 选「允许后台耗电」；并在「权限」中允许自启动。";
        }
        if (brand.contains("xiaomi") || brand.contains("redmi") || brand.contains("mi")) {
            return "小米/红米：设置 → 应用设置 → 应用管理 → 静雷聊天 → 省电策略 → 选「无限制」；并开启自启动与通知。";
        }
        if (brand.contains("huawei") || brand.contains("honor")) {
            return "华为/荣耀：设置 → 应用 → 应用服务 → 启动管理 → 关闭「自动管理」，手动勾选自启动、关联启动、后台活动；电池里选「手动管理」并允许后台运行。";
        }
        if (brand.contains("oppo") || brand.contains("oneplus") || brand.contains("realme")) {
            return "OPPO/一加/realme：设置 → 应用管理 → 静雷聊天 → 电池使用情况 → 允许后台运行 / 不受限制；并开启自启动。";
        }
        if (brand.contains("samsung")) {
            return "三星：设置 → 应用程序 → 静雷聊天 → 电池 → 选「不受限制的电池使用量」。";
        }
        return "通用：系统设置 → 应用 → 静雷聊天 → 电池/省电 → 设为「不受限制 / 允许后台运行」，并开启自启动与通知。";
    }

    /** P38：跳转厂商/系统设置页。target: battery | notification | app */
    @PluginMethod
    public void openKeepAliveSettings(PluginCall call) {
        String target = call.getString("target", "app");
        try {
            Intent intent;
            if ("battery".equals(target)) {
                intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
                    .setData(Uri.parse("package:" + getContext().getPackageName()));
            } else if ("notification".equals(target)) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
                } else {
                    intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                        .setData(Uri.parse("package:" + getContext().getPackageName()));
                }
            } else {
                intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                    .setData(Uri.parse("package:" + getContext().getPackageName()));
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception ex) {
            call.reject("无法打开设置页，请按提示手动进入", ex);
        }
    }

    /** P38：强制重建后台长连接（自检「立即修复」）。 */
    @PluginMethod
    public void restartKeepAlive(PluginCall call) {
        try {
            MessengerService.restart(getContext());
            call.resolve();
        } catch (Exception ex) {
            call.reject("重启后台服务失败", ex);
        }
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

    /**
     * P48：安卓 WebView 对 <a download> 支持不稳定，聊天附件改由原生下载。
     * 带上 WebView 的 Cookie 请求同源文件，流式写到系统下载目录；不把会话令牌暴露到 URL。
     */
    @PluginMethod
    public void downloadFile(PluginCall call) {
        String url = call.getString("url");
        String rawName = call.getString("name");
        if (url == null || !url.startsWith("https://")) {
            call.reject("下载地址不合法");
            return;
        }
        final String downloadName = rawName == null ? "attachment" : rawName.replaceAll("[\\\\/:*?\"<>|\\r\\n]", "_");
        final String safeName = downloadName.trim().isEmpty() ? "attachment" : downloadName;
        // 只允许下载当前站点文件，避免被恶意链接当作任意 URL fetch 通道
        String pageUrl = getBridge().getWebView() == null ? null : getBridge().getWebView().getUrl();
        if (pageUrl != null) {
            String pageHost = Uri.parse(pageUrl).getHost();
            String fileHost = Uri.parse(url).getHost();
            if (pageHost == null || fileHost == null || !pageHost.equalsIgnoreCase(fileHost)) {
                call.reject("只能下载本站文件");
                return;
            }
        }
        Executors.newSingleThreadExecutor().execute(() -> {
            HttpURLConnection conn = null;
            try {
                String cookie = CookieManager.getInstance().getCookie(url);
                conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setInstanceFollowRedirects(true);
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(30000);
                if (cookie != null && !cookie.isEmpty()) conn.setRequestProperty("Cookie", cookie);
                int code = conn.getResponseCode();
                if (code < 200 || code >= 300) throw new IOException("HTTP " + code);
                String mime = conn.getContentType();
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                    values.put(MediaStore.Downloads.MIME_TYPE, mime == null ? "application/octet-stream" : mime);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    Uri target = getContext().getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (target == null) throw new IOException("无法创建下载文件");
                    try (InputStream in = conn.getInputStream();
                         OutputStream out = getContext().getContentResolver().openOutputStream(target)) {
                        if (out == null) throw new IOException("无法写入下载目录");
                        copyStream(in, out);
                    }
                } else {
                    File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "静雷聊天");
                    if (!dir.exists() && !dir.mkdirs()) throw new IOException("无法创建下载目录");
                    File target = new File(dir, safeName);
                    try (InputStream in = conn.getInputStream(); OutputStream out = new FileOutputStream(target)) {
                        copyStream(in, out);
                    }
                    MediaScannerConnection.scanFile(getContext(), new String[]{target.getAbsolutePath()}, null, null);
                }
                final String done = safeName;
                getBridge().getActivity().runOnUiThread(() -> {
                    Toast.makeText(getContext(), "已保存到下载目录：" + done, Toast.LENGTH_LONG).show();
                    JSObject result = new JSObject();
                    result.put("name", done);
                    call.resolve(result);
                });
            } catch (Exception ex) {
                final String message = ex.getMessage() == null ? "下载失败" : ex.getMessage();
                getBridge().getActivity().runOnUiThread(() -> call.reject("下载失败：" + message));
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

    private static void copyStream(InputStream in, OutputStream out) throws IOException {
        byte[] buffer = new byte[8192];
        int read;
        while ((read = in.read(buffer)) > 0) out.write(buffer, 0, read);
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
