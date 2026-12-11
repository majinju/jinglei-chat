package com.jinglei.chat.web;

import android.content.Intent;
import android.os.Bundle;
import android.webkit.WebView;
import android.widget.Toast;
import com.getcapacitor.BridgeActivity;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    /** P28：根级「再按一次退出」窗口；有下级页面时由 JS 处理，不进入此窗口。 */
    private static final long EXIT_DOUBLE_TAP_MS = 2500;
    private long lastRootBackAt = 0;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // P36：debug 包开启 WebView 调试，便于真机 CDP 验收。
        // release 包（BuildConfig.DEBUG=false）保持关闭，且 CDP 需 adb forward 才能访问，
        // 普通用户无法通过局域网触达，不影响生产安全。
        if ((getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        // Capacitor 在 super.onCreate() 里完成 Bridge 初始化，插件必须在此之前注册。
        registerPlugin(JingleiNativePlugin.class);
        super.onCreate(savedInstanceState);
        // P22：App 完全退出后点通知冷启动，走 onCreate 而非 onNewIntent。
        // WebView 此时尚未加载完，用 postDelayed 延迟派发，确保 JS 监听已注册。
        Intent startIntent = getIntent();
        if (startIntent != null && startIntent.getBooleanExtra("jinglei_notification", false)) {
            final String t = startIntent.getStringExtra("jinglei_title");
            final String b = startIntent.getStringExtra("jinglei_body");
            final String g = startIntent.getStringExtra("jinglei_tag");
            final String callId = startIntent.getStringExtra("jinglei_call_id");
            final int fromId = startIntent.getIntExtra("jinglei_from_id", 0);
            final boolean video = startIntent.getBooleanExtra("jinglei_video", false);
            if (bridge != null && bridge.getWebView() != null) {
                bridge.getWebView().postDelayed(() -> dispatchNotificationTap(t, b, g, callId, fromId, video), 1500);
            }
            // 消费 intent，避免旋转屏幕后重复跳转
            startIntent.removeExtra("jinglei_notification");
        }
    }

    /**
     * P20：用原生生命周期兜底同步前后台标志。
     * 仅靠 WebView 的 visibilitychange 不可靠——按 HOME/锁屏后 WebView 线程会被冻结，
     * JS 事件可能来不及把 appInForeground 置 false，导致后台信使误判为前台而不弹通知。
     * 这里直接由 Activity 生命周期维护，完全不依赖 WebView 线程。
     */
    @Override
    public void onPause() {
        super.onPause();
        // P37：信使在独立进程，写 SP 供其读取 + startService 通知立即同步。
        syncMessengerForeground(false);
        // P36：让 Web 层只更新本地 UI（后台提示/音频），不发 sleep/wake 覆盖服务端状态。
        dispatchAppLifecycle("jinglei-app-pause");
    }

    @Override
    public void onResume() {
        super.onResume();
        syncMessengerForeground(true);
        // P26：回到前台即移除后台来电提醒；来电本身由 WebView 的 incoming 弹窗接管。
        MessengerService.clearCallNotification(this);
        // P26/P36：原生权威事件，替代不可靠的 visibilitychange。
        dispatchAppLifecycle("jinglei-app-resume");
    }

    /** P37：跨进程同步前后台状态到 :messenger 服务。 */
    private void syncMessengerForeground(boolean foreground) {
        getSharedPreferences(MessengerService.PREFS, MODE_PRIVATE)
            .edit().putBoolean(MessengerService.PREF_FOREGROUND, foreground).apply();
        MessengerService.syncForeground(this, foreground);
    }

    /** P36：由原生生命周期向 WebView 派发权威前后台事件。 */
    private void dispatchAppLifecycle(String event) {
        if (bridge == null || bridge.getWebView() == null) return;
        WebView webView = bridge.getWebView();
        webView.post(() -> webView.evaluateJavascript(
            "window.dispatchEvent(new Event('" + event + "'))", null));
    }

    /**
     * P28：安卓实体/手势返回键统一交给 Web 层唯一的 back 栈。
     * JS handled = 已退一级/已关弹窗：不退出、不提示、重置双击窗口；
     * 根级 pass → 2.5s 内第二次才真正退出，首次/超时弹原生 Toast。
     */
    @Override
    public void onBackPressed() {
        if (bridge == null || bridge.getWebView() == null) {
            super.onBackPressed();
            return;
        }
        WebView webView = bridge.getWebView();
        webView.evaluateJavascript(
            "(function(){try{return (window.WebthNavigation&&window.WebthNavigation.back({native:true}))?'handled':'pass';}catch(e){return 'pass';}})()",
            value -> {
                boolean handled = "\"handled\"".equals(value) || "handled".equals(value);
                if (handled) {
                    lastRootBackAt = 0;
                    return;
                }
                long now = System.currentTimeMillis();
                if (now - lastRootBackAt <= EXIT_DOUBLE_TAP_MS) {
                    lastRootBackAt = 0;
                    runOnUiThread(this::exitOnBack);
                } else {
                    lastRootBackAt = now;
                    runOnUiThread(() -> Toast.makeText(this, "再按一次退出", Toast.LENGTH_SHORT).show());
                }
            });
    }

    private void exitOnBack() {
        super.onBackPressed();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (intent == null || !intent.getBooleanExtra("jinglei_notification", false)) return;
        dispatchNotificationTap(
            intent.getStringExtra("jinglei_title"),
            intent.getStringExtra("jinglei_body"),
            intent.getStringExtra("jinglei_tag"),
            intent.getStringExtra("jinglei_call_id"),
            intent.getIntExtra("jinglei_from_id", 0),
            intent.getBooleanExtra("jinglei_video", false)
        );
    }

    /** 用户点系统通知时回到 WebView，并让 Web 层自行决定跳到会话或来电。 */
    private void dispatchNotificationTap(String title, String body, String tag,
                                         String callId, int fromId, boolean video) {
        if (bridge == null || bridge.getWebView() == null) return;
        WebView webView = bridge.getWebView();
        webView.post(() -> {
            try {
                JSONObject detail = new JSONObject();
                detail.put("title", title == null ? "" : title);
                detail.put("body", body == null ? "" : body);
                detail.put("tag", tag == null ? "" : tag);
                detail.put("callId", callId == null ? "" : callId);
                detail.put("fromId", fromId);
                detail.put("video", video);
                String json = detail.toString().replace("'", "\\'");
                webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('jinglei-notification-tap',{detail:" + json + "}))",
                    null
                );
            } catch (Exception ignored) {
                // 通知点击不应影响 WebView 正常工作
            }
        });
    }
}
