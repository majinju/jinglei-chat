package com.jinglei.chat.web;

import android.content.Intent;
import android.os.Bundle;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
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
            if (bridge != null && bridge.getWebView() != null) {
                bridge.getWebView().postDelayed(() -> dispatchNotificationTap(t, b, g), 1500);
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
        MessengerService.appInForeground = false;
    }

    @Override
    public void onResume() {
        super.onResume();
        MessengerService.appInForeground = true;
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (intent == null || !intent.getBooleanExtra("jinglei_notification", false)) return;
        dispatchNotificationTap(
            intent.getStringExtra("jinglei_title"),
            intent.getStringExtra("jinglei_body"),
            intent.getStringExtra("jinglei_tag")
        );
    }

    /** 用户点系统通知时回到 WebView，并让 Web 层自行决定跳到哪个会话。 */
    private void dispatchNotificationTap(String title, String body, String tag) {
        if (bridge == null || bridge.getWebView() == null) return;
        WebView webView = bridge.getWebView();
        webView.post(() -> {
            try {
                JSONObject detail = new JSONObject();
                detail.put("title", title == null ? "" : title);
                detail.put("body", body == null ? "" : body);
                detail.put("tag", tag == null ? "" : tag);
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
