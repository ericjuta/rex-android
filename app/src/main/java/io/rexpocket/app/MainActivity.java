package io.rexpocket.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import org.json.JSONObject;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

/** Bundled UI only. Rex runs remotely; backgrounding never stops its sessions. */
public final class MainActivity extends Activity {
    private static final String ORIGIN = "https://appassets.androidplatform.net";
    private static final int INBOUND_LIMIT = 8 * 1024 * 1024;
    private static final int OUTBOUND_LIMIT = 4 * 1024 * 1024;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final Map<String, Channel> channels = new ConcurrentHashMap<>();
    private final AtomicInteger queuedBytes = new AtomicInteger();
    private final OkHttpClient http = new OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS).readTimeout(0, TimeUnit.MILLISECONDS)
            .pingInterval(30, TimeUnit.SECONDS).minWebSocketMessageToCompress(1024).build();
    private WebView web;
    private boolean destroyed;

    @Override @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    public void onCreate(Bundle state) {
        super.onCreate(state);
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.rgb(12, 16, 22));
        web = new WebView(this);
        web.setBackgroundColor(Color.rgb(12, 16, 22));
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        setContentView(root);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsets.CONSUMED;
            });
        } else root.setFitsSystemWindows(true);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSafeBrowsingEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(true);
        WebView.setWebContentsDebuggingEnabled((getApplicationInfo().flags
                & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0);
        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // No external page can ever inherit the privileged bridge.
                return !isLocal(request.getUrl());
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (!"GET".equals(request.getMethod()) || !isLocal(request.getUrl())) return forbidden();
                String name = request.getUrl().getPath().substring("/assets/".length());
                if (name.isEmpty() || name.contains("..") || name.contains("\\") || name.startsWith("/")) return forbidden();
                try {
                    String type = name.endsWith(".js") ? "text/javascript" : name.endsWith(".css") ? "text/css"
                            : name.endsWith(".wasm") ? "application/wasm" : name.endsWith(".html") ? "text/html"
                            : name.endsWith(".svg") ? "image/svg+xml" : "application/octet-stream";
                    Map<String, String> headers = new HashMap<>();
                    headers.put("X-Content-Type-Options", "nosniff");
                    headers.put("Cache-Control", "no-store");
                    headers.put("Content-Security-Policy", "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-src 'none'");
                    return new WebResourceResponse(type, name.endsWith(".wasm") ? null : "UTF-8",
                            200, "OK", headers, getAssets().open(name));
                } catch (IOException e) {
                    return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", null, new ByteArrayInputStream(new byte[0]));
                }
            }
        });
        web.addJavascriptInterface(new Bridge(), "RexNative");
        web.loadUrl(ORIGIN + "/assets/index.html");
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::onBackPressed);
        }
    }

    private static boolean isLocal(Uri uri) {
        return "https".equals(uri.getScheme()) && "appassets.androidplatform.net".equals(uri.getHost())
                && uri.getPort() == -1 && uri.getPath() != null && uri.getPath().startsWith("/assets/");
    }
    private static WebResourceResponse forbidden() {
        return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", null, new ByteArrayInputStream(new byte[0]));
    }
    private void evaluate(String code) {
        ui.post(() -> { if (!destroyed) web.evaluateJavascript(code, null); });
    }
    private void event(String id, String type, String data, int code, Channel channel) {
        try {
            JSONObject value = new JSONObject().put("id", id).put("type", type);
            if (data != null) value.put("data", data);
            if (code != 0) value.put("code", code);
            String json = value.toString();
            int bytes = json.length() * 2;
            if (queuedBytes.addAndGet(bytes) > INBOUND_LIMIT && channel != null) {
                queuedBytes.addAndGet(-bytes);
                channel.fail("Terminal output exceeded the phone's delivery buffer.", 1008);
                return;
            }
            ui.post(() -> {
                if (destroyed || (channel != null && channel.silent)) {queuedBytes.addAndGet(-bytes); return;}
                web.evaluateJavascript("window.rexSocketEvent && window.rexSocketEvent(" + json + ")",
                        result -> queuedBytes.addAndGet(-bytes));
            });
        } catch (org.json.JSONException ignored) {
            // All fields are strings or integers constructed here.
        }
    }
    private boolean vpnActive() {
        ConnectivityManager manager = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
        for (Network network : manager.getAllNetworks()) {
            NetworkCapabilities capabilities = manager.getNetworkCapabilities(network);
            if (capabilities != null && capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return true;
        }
        return false;
    }

    private final class Channel extends WebSocketListener {
        final String id;
        volatile WebSocket socket;
        volatile boolean silent;
        boolean ended;
        Channel(String id) {this.id = id;}
        @Override public void onOpen(WebSocket ws, Response response) {
            socket = ws;
            if (silent) {ws.cancel(); return;}
            event(id, "open", null, 0, this);
        }
        @Override public void onMessage(WebSocket ws, String text) {event(id, "text", text, 0, this);}
        @Override public void onMessage(WebSocket ws, ByteString bytes) {event(id, "binary", bytes.base64(), 0, this);}
        @Override public void onClosing(WebSocket ws, int code, String reason) {ws.close(code, reason);}
        @Override public void onClosed(WebSocket ws, int code, String reason) {end(code, reason);}
        @Override public void onFailure(WebSocket ws, Throwable error, Response response) {
            fail(response != null ? "Rex connection rejected (HTTP " + response.code() + "). Check host access rules."
                    : "Connection failed. Check Tailscale, DNS, and the HTTPS certificate.", 1006);
        }
        synchronized void end(int code, String reason) {
            if (ended || silent) return;
            ended = true;
            channels.remove(id, this);
            event(id, "close", reason, code, null);
        }
        synchronized void fail(String message, int code) {
            if (ended || silent) return;
            ended = true;
            channels.remove(id, this);
            if (socket != null) socket.cancel();
            // Error delivery is bounded separately; never include provider payloads or tokens.
            event(id, "error", message, 0, null);
            event(id, "close", message, code, null);
        }
        void cancel() {silent = true; channels.remove(id, this); if (socket != null) socket.cancel();}
    }

    public final class Bridge {
        @JavascriptInterface public boolean open(String id, String url, String protocol) {
            if (destroyed || id == null || id.length() > 128 || channels.size() >= 32) return false;
            Channel previous = channels.remove(id);
            if (previous != null) previous.cancel();
            try {
                Uri uri = Uri.parse(url);
                String host = uri.getHost();
                boolean tls = "wss".equals(uri.getScheme());
                boolean tailnet = "ws".equals(uri.getScheme()) && host != null
                        && host.toLowerCase(Locale.ROOT).endsWith(".ts.net") && vpnActive();
                if ((!tls && !tailnet) || host == null || uri.getUserInfo() != null || uri.getFragment() != null
                        || uri.getQuery() != null || !("/api/control".equals(uri.getPath()) || "/api/data".equals(uri.getPath()))
                        || !("rex.control.v1".equals(protocol) || "rex.data.terminal.v1".equals(protocol))) {
                    throw new IllegalArgumentException();
                }
                Channel channel = new Channel(id);
                channels.put(id, channel);
                Request request = new Request.Builder().url(url).header("Sec-WebSocket-Protocol", protocol).build();
                channel.socket = http.newWebSocket(request, channel);
                return true;
            } catch (RuntimeException e) {
                Channel failed = channels.remove(id);
                if (failed != null) failed.cancel();
                event(id, "error", "Invalid host. Use HTTPS, or a .ts.net HTTP address while Tailscale is connected.", 0, null);
                event(id, "close", "Invalid host", 1006, null);
                return false;
            }
        }
        @JavascriptInterface public boolean sendText(String id, String text) {
            Channel c = channels.get(id);
            if (c == null || c.socket == null || c.silent || text == null) return false;
            if (text.length() > OUTBOUND_LIMIT / 2 || c.socket.queueSize() + text.length() * 3L > OUTBOUND_LIMIT
                    || !c.socket.send(text)) {c.fail("Host input buffer is full. Input was not queued.", 1008);return false;}
            return true;
        }
        @JavascriptInterface public boolean sendBinary(String id, String base64) {
            Channel c = channels.get(id);
            if (c == null || c.socket == null || c.silent || base64 == null) return false;
            if (base64.length() > OUTBOUND_LIMIT * 4 / 3) {c.fail("Binary message is too large.", 1009);return false;}
            ByteString bytes = ByteString.decodeBase64(base64);
            if (bytes == null || c.socket.queueSize() + bytes.size() > OUTBOUND_LIMIT || !c.socket.send(bytes)) {
                c.fail("Could not queue terminal message.", 1008); return false;
            }
            return true;
        }
        @JavascriptInterface public void close(String id) {Channel c = channels.remove(id); if (c != null) c.cancel();}
        @JavascriptInterface public void saveHost(String host) {
            if (host != null && host.length() < 2048) getPreferences(MODE_PRIVATE).edit().putString("host", host).apply();
        }
        @JavascriptInterface public String loadHost() {return getPreferences(MODE_PRIVATE).getString("host", "");}
        @JavascriptInterface public void copy(String text) {
            if (text == null || text.length() > 1048576) return;
            ui.post(() -> ((ClipboardManager) getSystemService(CLIPBOARD_SERVICE)).setPrimaryClip(ClipData.newPlainText("Rex selection", text)));
        }
        @JavascriptInterface public String paste() {
            FutureTask<String> task = new FutureTask<>(() -> {
                ClipboardManager clipboard = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                ClipData clip = clipboard.getPrimaryClip();
                if (clip == null || clip.getItemCount() == 0) return "";
                CharSequence text = clip.getItemAt(0).getText();
                return text != null && text.length() <= 65536 ? text.toString() : "";
            });
            ui.post(task);
            try {return task.get(3, TimeUnit.SECONDS);} catch (Exception e) {return "";}
        }
    }
    @Override public void onBackPressed() {
        web.evaluateJavascript("Boolean(window.rexBack && window.rexBack())", handled -> {
            if (!"true".equals(handled)) moveTaskToBack(true);
        });
    }
    @Override protected void onPause() {
        evaluate("window.rexLifecycle && window.rexLifecycle('pause')");
        super.onPause();
    }
    @Override protected void onResume() {
        super.onResume();
        if (web != null) evaluate("window.rexLifecycle && window.rexLifecycle('resume')");
    }
    @Override protected void onDestroy() {
        destroyed = true;
        for (Channel c : channels.values()) c.cancel();
        channels.clear();
        http.dispatcher().cancelAll(); http.dispatcher().executorService().shutdown(); http.connectionPool().evictAll();
        web.removeJavascriptInterface("RexNative"); web.destroy();
        super.onDestroy();
    }
}
