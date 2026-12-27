package com.birdfy.viewer;

import android.app.Activity;
import android.app.UiModeManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.Toast;

/**
 * Thin native shell: hosts the viewer UI (assets/index.html) in a WebView and
 * exposes a small bridge for persistent settings and controlling the ntfy
 * background push service. All gallery / playback / recognition logic lives in
 * the web UI; the native side exists for WebView + real background notifications.
 */
public class MainActivity extends Activity {

    static final String PREFS = "birdfy";
    private WebView web;
    private View customView;                              // fullscreen video surface, when showing
    private WebChromeClient.CustomViewCallback customViewCallback;
    private FullscreenChrome chrome;
    private String pendingEvent; // event id to open, delivered from a notification tap

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        pendingEvent = getIntent() != null ? getIntent().getStringExtra("openEvent") : null;

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        // A bare WebChromeClient has no onShowCustomView, which makes
        // requestFullscreen() a silent no-op: HTML5 video can never leave the
        // page bounds. Hosting the custom view is what actually grants
        // fullscreen playback.
        chrome = new FullscreenChrome();
        web.setWebChromeClient(chrome);
        web.addJavascriptInterface(new Bridge(), "Android");
        setContentView(web);

        // ?tv=1 lets the web UI lay itself out for a remote; see IS_TV in app.js.
        web.loadUrl("file:///android_asset/index.html" + (isTelevision() ? "?tv=1" : ""));

        if (Build.VERSION.SDK_INT >= 33) requestNotifPermission();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        String ev = intent != null ? intent.getStringExtra("openEvent") : null;
        if (ev != null && web != null) {
            final String e = ev.replace("'", "");
            web.post(() -> web.evaluateJavascript("window.openEvent && window.openEvent('" + e + "')", null));
        }
    }

    /**
     * Hosts the view WebView hands over for fullscreen HTML5 video. Without
     * this the page's requestFullscreen() resolves to nothing at all.
     */
    private class FullscreenChrome extends WebChromeClient {
        @Override
        public void onShowCustomView(View view, CustomViewCallback callback) {
            if (customView != null) { callback.onCustomViewHidden(); return; }
            customView = view;
            customViewCallback = callback;
            ViewGroup decor = (ViewGroup) getWindow().getDecorView();
            decor.addView(customView, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            web.setVisibility(View.GONE);
            setSystemBarsHidden(true);
            customView.requestFocus();
        }

        @Override
        public void onHideCustomView() {
            if (customView == null) return;
            ((ViewGroup) getWindow().getDecorView()).removeView(customView);
            customView = null;
            web.setVisibility(View.VISIBLE);
            setSystemBarsHidden(false);
            if (customViewCallback != null) {
                customViewCallback.onCustomViewHidden();
                customViewCallback = null;
            }
            web.requestFocus();
        }
    }

    private void setSystemBarsHidden(boolean hidden) {
        View decor = getWindow().getDecorView();
        decor.setSystemUiVisibility(hidden
                ? View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                : View.SYSTEM_UI_FLAG_VISIBLE);
    }

    /** True on Android TV, where there is no touchscreen and focus must be visible. */
    private boolean isTelevision() {
        try {
            UiModeManager um = (UiModeManager) getSystemService(Context.UI_MODE_SERVICE);
            if (um != null && um.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION) return true;
        } catch (Throwable ignored) {}
        return getPackageManager().hasSystemFeature(PackageManager.FEATURE_LEANBACK);
    }

    /**
     * The remote's Back key. The web UI owns the view stack, so ask it first and
     * only exit when it is already showing the gallery. Without this, Back from
     * an event quits the app outright, which on a TV feels like a crash.
     */
    @Override
    public void onBackPressed() {
        if (customView != null) {
            // Back out of fullscreen first, or the app exits from under the video.
            chrome.onHideCustomView();
            return;
        }
        if (web == null) { super.onBackPressed(); return; }
        web.evaluateJavascript("window.goBack ? window.goBack() : false", new ValueCallback<String>() {
            @Override public void onReceiveValue(String handled) {
                if (!"true".equals(handled)) MainActivity.super.onBackPressed();
            }
        });
    }

    private void requestNotifPermission() {
        try {
            if (checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                    != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 1);
            }
        } catch (Throwable ignored) {}
    }

    /** JS-callable bridge. Everything here runs on a binder thread. */
    public class Bridge {
        @JavascriptInterface
        public String getPref(String key, String def) {
            return prefs().getString(key, def);
        }

        @JavascriptInterface
        public void setPref(String key, String val) {
            prefs().edit().putString(key, val).apply();
        }

        @JavascriptInterface
        public void startWatch() {
            NtfyService.start(MainActivity.this);
        }

        @JavascriptInterface
        public void stopWatch() {
            NtfyService.stop(MainActivity.this);
        }

        @JavascriptInterface
        public boolean isWatching() {
            return NtfyService.running;
        }

        @JavascriptInterface
        public String takePendingEvent() {
            String e = pendingEvent;
            pendingEvent = null;
            return e == null ? "" : e;
        }

        @JavascriptInterface
        public void toast(String msg) {
            runOnUiThread(() -> Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show());
        }
    }

    private SharedPreferences prefs() {
        return getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }
}
