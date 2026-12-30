package io.github.percique.hostnotes;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.appwidget.AppWidgetManager;
import android.content.*;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Insets;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.net.http.SslError;
import android.os.*;
import android.provider.MediaStore;
import android.view.*;
import android.webkit.*;
import android.widget.*;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.util.*;
import org.json.JSONObject;

/** Hardened WebView shell for the configured Hostnotes origin with offline SW support and native bridge. */
public class Main extends Activity {
    private static final int LIGHT = 0xFFFCFCFB, DARK = 0xFF232225;
    private static final int REQ_FILE = 1001, REQ_NOTIF = 1002;
    private static volatile Main alive;

    private FrameLayout root;
    private WebView web;
    private LinearLayout offline;
    private TextView offTitle, offBody;
    private Button retryBtn, quickBtn, changeBtn;

    private String loadedOrigin;
    private volatile boolean pageOnOrigin;
    private boolean dark, failed, sslFailed, needClearHistory, loaded, webReady, backOn, resumed, pendingRefresh;
    private float top, bottom;
    private String pendingType, pendingId;
    private Object back;

    private ValueCallback<Uri[]> fileCallback;
    private Uri cameraUri;
    private File cameraFile;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        readAction(getIntent());
        if (!Config.hasServer(this)) {
            redirectToConnect(null);
            return;
        }
        alive = this;
        loadedOrigin = Config.site(this);

        SharedPreferences prefs = getPreferences(0);
        boolean sysNight = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
        dark = prefs.contains("dark") ? prefs.getBoolean("dark", false) : sysNight;
        edgeToEdge();

        root = new FrameLayout(this);
        web = new WebView(this);
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        root.addView(offlineView(), new FrameLayout.LayoutParams(-1, -1));
        setContentView(root);
        paint();
        setUpWeb();

        root.setOnApplyWindowInsetsListener((v, in) -> {
            Insets bars = in.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            int ime = in.getInsets(WindowInsets.Type.ime()).bottom;
            v.setPadding(bars.left, 0, bars.right, ime);
            float den = getResources().getDisplayMetrics().density;
            top = bars.top / den;
            bottom = ime > 0 ? 0 : bars.bottom / den;
            pushInsets();
            return WindowInsets.CONSUMED;
        });

        String startUrl = Config.siteUrl(this);
        if (state == null || web.restoreState(state) == null) {
            web.loadUrl(startUrl);
        } else {
            String restored = web.getUrl();
            if (restored == null || !Config.ours(this, Uri.parse(restored))) {
                web.loadUrl(startUrl);
            } else {
                pageOnOrigin = true;
            }
        }
    }

    private void redirectToConnect(String prefillOrigin) {
        Intent i = new Intent(this, Connect.class);
        if (prefillOrigin != null && !prefillOrigin.isEmpty()) i.putExtra(Connect.EXTRA_PREFILL, prefillOrigin);
        if (pendingType != null) {
            i.putExtra(Connect.EXTRA_MAIN_ACTION, pendingType);
            if (Config.validId(pendingId)) i.putExtra(Connect.EXTRA_MAIN_ID, pendingId);
        }
        startActivity(i);
        finish();
    }

    private static WebResourceResponse blockIfDisallowedCleartext(WebResourceRequest r) {
        if (r == null || r.getUrl() == null) return null;
        Uri u = r.getUrl();
        if ("http".equalsIgnoreCase(u.getScheme()) && !Config.isCleartextAllowed(u.getHost())) {
            return new WebResourceResponse("text/plain", "utf-8", 403, "Cleartext Blocked",
                    Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
        }
        return null;
    }

    private void setUpWeb() {
        if (Config.isDebug(this)) WebView.setWebContentsDebuggingEnabled(true);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setCacheMode(WebSettings.LOAD_DEFAULT); // allow service worker offline serving
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setSupportMultipleWindows(false);
        s.setSupportZoom(false);
        s.setTextZoom(Math.round(100 * Math.min(1.3f, getResources().getConfiguration().fontScale)));
        s.setUserAgentString(s.getUserAgentString() + Config.UA_SUFFIX);

        try {
            ServiceWorkerController swc = ServiceWorkerController.getInstance();
            ServiceWorkerWebSettings sw = swc.getServiceWorkerWebSettings();
            sw.setCacheMode(WebSettings.LOAD_DEFAULT);
            sw.setAllowFileAccess(false);
            sw.setAllowContentAccess(false);
            sw.setBlockNetworkLoads(false);
            swc.setServiceWorkerClient(new ServiceWorkerClient() {
                @Override public WebResourceResponse shouldInterceptRequest(WebResourceRequest r) {
                    return blockIfDisallowedCleartext(r);
                }
            });
        } catch (Throwable ignored) {
        }

        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);

        Bridge bridge = new Bridge();
        web.addJavascriptInterface(bridge, "Native");
        web.addJavascriptInterface(bridge, "NotesNative");

        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                return blockIfDisallowedCleartext(r);
            }

            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                if (Config.ours(Main.this, r.getUrl())) return false;
                external(r.getUrl());
                return true;
            }

            @Override public void onPageStarted(WebView v, String url, Bitmap icon) {
                if (url == null || url.startsWith("chrome-error:") || "about:blank".equals(url)) {
                    pageOnOrigin = false;
                    return;
                }
                failed = false;
                sslFailed = false;
                webReady = false;
                Uri u = Uri.parse(url);
                if (!Config.ours(Main.this, u)) {
                    pageOnOrigin = false;
                    v.stopLoading();
                    String home = Config.siteUrl(Main.this);
                    if (home != null) v.loadUrl(home);
                    return;
                }
                pageOnOrigin = true;
            }

            @Override public void onPageCommitVisible(WebView v, String url) {
                if (!failed && needClearHistory) {
                    v.clearHistory();
                    needClearHistory = false;
                }
                pushInsets();
            }

            @Override public void onPageFinished(WebView v, String url) {
                pageOnOrigin = !failed && url != null && Config.ours(Main.this, Uri.parse(url));
                loaded = !failed;
                offline.setVisibility(failed ? View.VISIBLE : View.GONE);
                if (failed) {
                    syncBack();
                    return;
                }
                if (needClearHistory) {
                    v.clearHistory();
                    needClearHistory = false;
                }
                pushInsets();
                syncBack();
                CookieManager.getInstance().flush();
            }

            @Override public void doUpdateVisitedHistory(WebView v, String url, boolean reload) {
                syncBack();
            }

            @Override public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
                if (r.isForMainFrame() && Config.ours(Main.this, r.getUrl())) fail(false);
            }

            @Override public void onReceivedHttpError(WebView v, WebResourceRequest r, WebResourceResponse e) {
                if (r.isForMainFrame() && Config.ours(Main.this, r.getUrl()) && e.getStatusCode() >= 500) fail(false);
            }

            @Override public void onReceivedSslError(WebView v, SslErrorHandler handler, SslError error) {
                // Never ignore certificate errors
                handler.cancel();
                String url = error == null ? null : error.getUrl();
                if (url != null && Config.ours(Main.this, Uri.parse(url))) fail(true);
            }

            @Override public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail d) {
                pageOnOrigin = false;
                root.removeView(v);
                v.destroy();
                web = null;
                recreate();
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
                return openFileChooser(cb, p);
            }
        });

        web.setDownloadListener((url, ua, disposition, mime, length) -> download(url, disposition, mime));
    }

    // ---- File chooser & camera capture

    private boolean openFileChooser(ValueCallback<Uri[]> cb, WebChromeClient.FileChooserParams params) {
        if (fileCallback != null) fileCallback.onReceiveValue(null);
        fileCallback = cb;
        cameraUri = null;
        cameraFile = null;

        List<String> mimes = normalizeAccept(params.getAcceptTypes());
        boolean allowImages = mimes.isEmpty();
        for (String m : mimes) {
            if ("*/*".equals(m) || m.startsWith("image/")) { allowImages = true; break; }
        }

        Intent pick = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE);
        if (mimes.size() == 1) {
            pick.setType(mimes.get(0));
        } else {
            pick.setType("*/*");
            if (!mimes.isEmpty()) pick.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0]));
        }
        if (params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
            pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }

        Intent cam = null;
        if (allowImages) {
            try {
                File[] out = new File[1];
                Uri uri = CameraProvider.createPhoto(this, out);
                Intent ci = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
                ci.putExtra(MediaStore.EXTRA_OUTPUT, uri);
                ci.setClipData(ClipData.newRawUri("", uri));
                ci.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                if (ci.resolveActivity(getPackageManager()) != null) {
                    cam = ci;
                    cameraUri = uri;
                    cameraFile = out[0];
                } else {
                    out[0].delete();
                }
            } catch (Exception ignored) {
            }
        }

        try {
            if (params.isCaptureEnabled() && cam != null) {
                startActivityForResult(cam, REQ_FILE);
            } else {
                Intent chooser = Intent.createChooser(pick, getString(R.string.action_choose_file));
                if (cam != null) chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Intent[]{cam});
                startActivityForResult(chooser, REQ_FILE);
            }
            return true;
        } catch (ActivityNotFoundException e) {
            fileCallback = null;
            if (cameraFile != null) cameraFile.delete();
            cameraFile = null;
            cameraUri = null;
            return false;
        }
    }

    private static List<String> normalizeAccept(String[] raw) {
        List<String> out = new ArrayList<>();
        if (raw == null) return out;
        MimeTypeMap map = MimeTypeMap.getSingleton();
        for (String item : raw) {
            if (item == null) continue;
            for (String part : item.split(",")) {
                String t = part.trim();
                if (t.isEmpty()) continue;
                if (t.startsWith(".")) {
                    String m = map.getMimeTypeFromExtension(t.substring(1).toLowerCase(Locale.ROOT));
                    if (m != null && !out.contains(m)) out.add(m);
                } else if (t.contains("/") && !out.contains(t)) {
                    out.add(t);
                }
            }
        }
        return out;
    }

    @SuppressWarnings("deprecation")
    @Override protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (req != REQ_FILE || fileCallback == null) return;
        ValueCallback<Uri[]> cb = fileCallback;
        fileCallback = null;
        Uri[] result = null;
        if (res == RESULT_OK) {
            if (data != null && data.getClipData() != null) {
                ClipData cd = data.getClipData();
                List<Uri> uris = new ArrayList<>(cd.getItemCount());
                for (int i = 0; i < cd.getItemCount(); i++) {
                    Uri u = cd.getItemAt(i).getUri();
                    if (u != null) uris.add(u);
                }
                if (!uris.isEmpty()) result = uris.toArray(new Uri[0]);
            } else if (data != null && data.getData() != null) {
                result = new Uri[]{data.getData()};
            } else if (cameraFile != null && cameraFile.exists() && cameraFile.length() > 0 && cameraUri != null) {
                result = new Uri[]{cameraUri};
            }
        }
        if (result == null && cameraFile != null) cameraFile.delete();
        cameraFile = null;
        cameraUri = null;
        cb.onReceiveValue(result);
    }

    // ---- External links & downloads

    private void external(Uri u) {
        if (u == null || (!"https".equals(u.getScheme()) && !"http".equals(u.getScheme()))) return;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, u).addCategory(Intent.CATEGORY_BROWSABLE));
        } catch (ActivityNotFoundException ignored) {
        }
    }

    private void download(String url, String disposition, String mime) {
        Uri u = Uri.parse(url);
        if (!Config.ours(this, u)) { external(u); return; }
        String name = URLUtil.guessFileName(url, disposition, mime);
        DownloadManager.Request r = new DownloadManager.Request(u)
                .setTitle(name)
                .setMimeType(mime)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
        String cookie = Config.rawCookie(this);
        if (cookie != null) r.addRequestHeader("Cookie", cookie);
        getSystemService(DownloadManager.class).enqueue(r);
        Toast.makeText(this, R.string.toast_downloading, Toast.LENGTH_LONG).show();
    }

    // ---- Actions & native -> web events

    private void readAction(Intent i) {
        if (i == null) return;
        String act = i.getAction();
        String type = i.getStringExtra("action");
        String id = i.getStringExtra("id");
        if (Config.ACTION_NEW.equals(act)) { type = "new"; id = null; }
        else if (Config.ACTION_SEARCH.equals(act)) { type = "search"; id = null; }

        if ("new".equals(type) || "search".equals(type)) {
            pendingType = type;
            pendingId = null;
        } else if ("open".equals(type) && Config.validId(id)) {
            pendingType = "open";
            pendingId = id;
        }
    }

    @Override protected void onNewIntent(Intent i) {
        super.onNewIntent(i);
        setIntent(i);
        readAction(i);
        if (!Config.hasServer(this)) {
            redirectToConnect(null);
            return;
        }
        if (syncOriginIfChanged()) return;
        if (resumed && webReady && !failed) flushPendingAction();
    }

    private boolean syncOriginIfChanged() {
        String current = Config.site(this);
        if (current == null) {
            redirectToConnect(null);
            return true;
        }
        if (!current.equals(loadedOrigin) && web != null) {
            loadedOrigin = current;
            pageOnOrigin = false;
            webReady = false;
            failed = false;
            sslFailed = false;
            needClearHistory = true;
            offline.setVisibility(View.GONE);
            web.clearCache(true);
            web.clearHistory();
            web.loadUrl(Config.siteUrl(this));
            return true;
        }
        return false;
    }

    private void flushPendingAction() {
        if (pendingType == null || web == null || failed) return;
        String type = pendingType, id = pendingId;
        pendingType = null;
        pendingId = null;
        dispatchEvent(type, id);
    }

    private void dispatchEvent(String type, String id) {
        if (web == null || failed || !pageOnOrigin) return;
        try {
            JSONObject d = new JSONObject();
            d.put("type", type);
            if ("open".equals(type)) {
                if (!Config.validId(id)) return;
                d.put("id", id);
            }
            String js = "window.dispatchEvent(new CustomEvent('shn-native',{detail:JSON.parse("
                    + JSONObject.quote(d.toString()) + ")}))";
            web.evaluateJavascript(js, null);
        } catch (Exception ignored) {
        }
    }

    static void notifyRefresh() {
        Main m = alive;
        if (m == null) return;
        m.runOnUiThread(() -> {
            if (m.web == null || m.isDestroyed() || m.failed) return;
            if (m.resumed && (m.webReady || m.loaded)) {
                m.dispatchEvent("refresh", null);
            } else {
                m.pendingRefresh = true;
            }
        });
    }

    // ---- Change server

    private void confirmChangeServer() {
        String current = Config.site(this);
        String label = current == null ? "" : current;
        int waiting = Queue.countForOrigin(this, current);
        if (waiting == 0) waiting = Queue.totalCount(this);
        String msg = waiting > 0
                ? getResources().getQuantityString(R.plurals.change_server_queue, waiting, label, waiting)
                : getString(R.string.change_server_body, label);
        new AlertDialog.Builder(this)
                .setTitle(R.string.change_server_title)
                .setMessage(msg)
                .setPositiveButton(R.string.action_change_server, (d, w) -> {
                    pageOnOrigin = false;
                    Config.clearServerState(this, web);
                    redirectToConnect(current);
                })
                .setNegativeButton(R.string.action_cancel, null)
                .show();
    }

    // ---- Back button

    private void syncBack() {
        if (Build.VERSION.SDK_INT < 33 || web == null) return;
        boolean can = !failed && web.canGoBack();
        if (can == backOn) return;
        if (back == null) back = (OnBackInvokedCallback) this::goBack;
        if (can) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, (OnBackInvokedCallback) back);
        } else {
            getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback((OnBackInvokedCallback) back);
        }
        backOn = can;
    }

    private void goBack() {
        if (web != null && !failed && web.canGoBack()) {
            web.goBack();
            web.post(this::syncBack);
        } else {
            moveTaskToBack(true);
        }
    }

    @SuppressWarnings("deprecation")
    @Override public void onBackPressed() { goBack(); }

    // ---- Look & native offline screen

    private void paint() {
        int bg = dark ? DARK : LIGHT;
        int ink = dark ? 0xFFDDDBDF : 0xFF38373A;
        int mut = dark ? 0xFF9B99A1 : 0xFF757379;
        int acc = dark ? 0xFFEA6962 : 0xFFDC4F49;
        int line = dark ? 0xFF37363A : 0xFFE9E8EA;
        float den = getResources().getDisplayMetrics().density;

        getWindow().getDecorView().setBackgroundColor(bg);
        root.setBackgroundColor(bg);
        if (web != null) web.setBackgroundColor(bg);
        offline.setBackgroundColor(bg);
        offTitle.setTextColor(ink);
        offBody.setTextColor(mut);

        GradientDrawable pri = new GradientDrawable();
        pri.setColor(acc);
        pri.setCornerRadius(12 * den);
        retryBtn.setBackground(pri);
        retryBtn.setTextColor(0xFFFFFFFF);

        GradientDrawable sec = new GradientDrawable();
        sec.setColor(0x00000000);
        sec.setStroke(Math.max(1, Math.round(den)), line);
        sec.setCornerRadius(12 * den);
        quickBtn.setBackground(sec);
        quickBtn.setTextColor(ink);

        changeBtn.setBackground(null);
        changeBtn.setTextColor(mut);

        int m = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
        WindowInsetsController ctrl = getWindow().getInsetsController();
        if (ctrl != null) ctrl.setSystemBarsAppearance(dark ? 0 : m, m);
        getSplashScreen().setSplashScreenTheme(dark ? R.style.SplashDark : R.style.SplashLight);
    }

    private void pushInsets() {
        if (web == null) return;
        web.evaluateJavascript("(function(e){if(!e)return;var s=e.style;s.setProperty('--nsat','" + top
                + "px');s.setProperty('--nsab','" + bottom + "px')})(document.documentElement)", null);
    }

    private void fail(boolean isSsl) {
        failed = true;
        sslFailed = isSsl;
        needClearHistory = true;
        pageOnOrigin = false;
        loaded = false;
        webReady = false;
        offTitle.setText(isSsl ? R.string.offline_cert_title : R.string.offline_title);
        offBody.setText(isSsl ? R.string.offline_cert_body : R.string.offline_body);
        offline.setVisibility(View.VISIBLE);
        syncBack();
    }

    @SuppressWarnings("deprecation")
    private void edgeToEdge() {
        getWindow().setDecorFitsSystemWindows(false);
    }

    private View offlineView() {
        float den = getResources().getDisplayMetrics().density;
        int pad = Math.round(28 * den);
        offline = new LinearLayout(this);
        offline.setOrientation(LinearLayout.VERTICAL);
        offline.setGravity(Gravity.CENTER);
        offline.setPadding(pad, pad, pad, pad);
        offline.setClickable(true);
        offline.setVisibility(View.GONE);

        offTitle = new TextView(this);
        offTitle.setText(R.string.offline_title);
        offTitle.setTextSize(20);
        offTitle.setTypeface(android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL));
        offTitle.setGravity(Gravity.CENTER);
        offline.addView(offTitle);

        offBody = new TextView(this);
        offBody.setText(R.string.offline_body);
        offBody.setTextSize(15);
        offBody.setGravity(Gravity.CENTER);
        offBody.setPadding(0, Math.round(10 * den), 0, Math.round(24 * den));
        offline.addView(offBody);

        LinearLayout btns = new LinearLayout(this);
        btns.setOrientation(LinearLayout.HORIZONTAL);
        btns.setGravity(Gravity.CENTER);

        retryBtn = new Button(this);
        retryBtn.setText(R.string.action_retry);
        retryBtn.setAllCaps(false);
        retryBtn.setTextSize(15);
        retryBtn.setPadding(Math.round(20 * den), Math.round(10 * den), Math.round(20 * den), Math.round(10 * den));
        retryBtn.setOnClickListener(v -> {
            String url = Config.siteUrl(this);
            if (url == null) { redirectToConnect(null); return; }
            offTitle.setText(R.string.offline_connecting);
            if (web != null) {
                web.loadUrl(url);
                web.postDelayed(() -> {
                    if (failed) offTitle.setText(sslFailed ? R.string.offline_cert_title : R.string.offline_title);
                }, 1500);
            }
        });
        LinearLayout.LayoutParams lp1 = new LinearLayout.LayoutParams(-2, -2);
        lp1.setMarginEnd(Math.round(10 * den));
        btns.addView(retryBtn, lp1);

        quickBtn = new Button(this);
        quickBtn.setText(R.string.action_quick_note);
        quickBtn.setAllCaps(false);
        quickBtn.setTextSize(15);
        quickBtn.setPadding(Math.round(18 * den), Math.round(10 * den), Math.round(18 * den), Math.round(10 * den));
        quickBtn.setOnClickListener(v -> startActivity(new Intent(this, Capture.class)));
        btns.addView(quickBtn, new LinearLayout.LayoutParams(-2, -2));

        offline.addView(btns, new LinearLayout.LayoutParams(-2, -2));

        changeBtn = new Button(this);
        changeBtn.setText(R.string.action_change_server);
        changeBtn.setAllCaps(false);
        changeBtn.setTextSize(14);
        changeBtn.setPadding(Math.round(16 * den), Math.round(12 * den), Math.round(16 * den), Math.round(12 * den));
        changeBtn.setOnClickListener(v -> confirmChangeServer());
        LinearLayout.LayoutParams lpChange = new LinearLayout.LayoutParams(-2, -2);
        lpChange.topMargin = Math.round(12 * den);
        offline.addView(changeBtn, lpChange);

        return offline;
    }

    // ---- Lifecycle

    private void maybeAskNotifications() {
        if (Build.VERSION.SDK_INT < 33) return;
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return;
        if (!Queue.needsNotificationPermission(this)) return;
        SharedPreferences p = getPreferences(0);
        if (p.getBoolean("asked_notif", false)) return;
        p.edit().putBoolean("asked_notif", true).apply();
        requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIF);
    }

    @Override public void onRequestPermissionsResult(int req, String[] perms, int[] res) {
        super.onRequestPermissionsResult(req, perms, res);
        if (req == REQ_NOTIF && res.length > 0 && res[0] == PackageManager.PERMISSION_GRANTED) {
            Queue.refreshNotifications(getApplicationContext());
        }
    }

    @Override public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        if (failed && !getPreferences(0).contains("dark")) {
            dark = (newConfig.uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
            paint();
        }
    }

    @Override protected void onSaveInstanceState(Bundle b) {
        super.onSaveInstanceState(b);
        if (web != null) web.saveState(b);
    }

    @Override protected void onPause() {
        resumed = false;
        super.onPause();
        if (web != null) web.onPause();
        CookieManager.getInstance().flush();
        if (Config.hasServer(this)) {
            Context app = getApplicationContext();
            Queue.kickIfPending(app);
            NotesWidget.refreshIfPresent(app);
            Folders.refreshAsync(app, null);
        }
    }

    @Override protected void onResume() {
        super.onResume();
        if (web == null) return;
        if (syncOriginIfChanged()) return;
        resumed = true;
        web.onResume();
        if (webReady && !failed) flushPendingAction();
        if (pendingRefresh && (webReady || loaded) && !failed) {
            pendingRefresh = false;
            dispatchEvent("refresh", null);
        }
        Context app = getApplicationContext();
        Queue.kickIfPending(app);
        NotesWidget.refreshIfPresent(app);
        Folders.refreshAsync(app, null);
        maybeAskNotifications();
    }

    @Override protected void onDestroy() {
        if (alive == this) alive = null;
        pageOnOrigin = false;
        if (fileCallback != null) { fileCallback.onReceiveValue(null); fileCallback = null; }
        if (web != null) { root.removeView(web); web.destroy(); web = null; }
        super.onDestroy();
    }

    private boolean isBridgeAllowedOnUi() {
        if (!pageOnOrigin || web == null) return false;
        String url = web.getUrl();
        return url != null && Config.ours(Main.this, Uri.parse(url));
    }

    /** Native JS bridge exposed as window.Native (and window.NotesNative), active only on the configured origin. */
    private class Bridge {
        @JavascriptInterface public int version() {
            return pageOnOrigin ? Config.VERSION : 0;
        }

        @JavascriptInterface public void ready() {
            runOnUiThread(() -> {
                if (!isBridgeAllowedOnUi()) return;
                webReady = true;
                pushInsets();
                flushPendingAction();
                if (pendingRefresh && !failed) {
                    pendingRefresh = false;
                    dispatchEvent("refresh", null);
                }
                CookieManager.getInstance().flush();
                Context app = getApplicationContext();
                Queue.kickIfPending(app);
                NotesWidget.refreshIfPresent(app);
                Folders.refreshAsync(app, null);
            });
        }

        @JavascriptInterface public void theme(boolean d) {
            runOnUiThread(() -> {
                if (!isBridgeAllowedOnUi()) return;
                dark = d;
                getPreferences(0).edit().putBoolean("dark", d).apply();
                paint();
            });
        }

        @JavascriptInterface public void haptic(String kind) {
            if (!pageOnOrigin) return;
            int k = "ok".equals(kind) ? HapticFeedbackConstants.CONFIRM
                    : "tick".equals(kind) ? HapticFeedbackConstants.CLOCK_TICK : -1;
            if (k >= 0) {
                runOnUiThread(() -> {
                    if (isBridgeAllowedOnUi()) root.performHapticFeedback(k);
                });
            }
        }

        @JavascriptInterface public void share(String title, String text) {
            runOnUiThread(() -> {
                if (!isBridgeAllowedOnUi()) return;
                Intent i = new Intent(Intent.ACTION_SEND).setType("text/plain");
                if (title != null && !title.isEmpty()) i.putExtra(Intent.EXTRA_SUBJECT, title);
                i.putExtra(Intent.EXTRA_TEXT, text == null ? "" : text);
                try {
                    startActivity(Intent.createChooser(i,
                            title != null && !title.isEmpty() ? title : getString(R.string.action_share)));
                } catch (ActivityNotFoundException ignored) {
                }
            });
        }

        @JavascriptInterface public void refreshWidget() {
            runOnUiThread(() -> {
                if (isBridgeAllowedOnUi()) NotesWidget.now(getApplicationContext());
            });
        }

        @JavascriptInterface public void addWidget() {
            runOnUiThread(() -> {
                if (!isBridgeAllowedOnUi()) return;
                AppWidgetManager m = getSystemService(AppWidgetManager.class);
                ComponentName cn = new ComponentName(Main.this, NotesWidget.class);
                if (!m.isRequestPinAppWidgetSupported() || !m.requestPinAppWidget(cn, null, null)) {
                    Toast.makeText(Main.this, R.string.toast_add_widget_manual, Toast.LENGTH_LONG).show();
                }
            });
        }

        @JavascriptInterface public void changeServer() {
            runOnUiThread(() -> {
                if (isBridgeAllowedOnUi()) confirmChangeServer();
            });
        }
    }
}
