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
