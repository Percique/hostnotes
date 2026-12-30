package io.github.percique.hostnotes;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Insets;
import android.os.Bundle;
import android.view.*;
import android.view.inputmethod.EditorInfo;
import android.widget.*;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.security.cert.CertPathValidatorException;
import java.security.cert.CertificateException;
import javax.net.ssl.SSLException;
import org.json.JSONObject;

/** First-run and server-switch setup screen that validates GET /api/state before saving an origin. */
public class Connect extends Activity {
    static final String EXTRA_PREFILL = "prefill";
    static final String EXTRA_PENDING_DRAFT = "pending_draft";
    static final String EXTRA_OPEN_CAPTURE = "open_capture";
    static final String EXTRA_MAIN_ACTION = "main_action";
    static final String EXTRA_MAIN_ID = "main_id";

    private EditText serverInput;
    private TextView errorView, hintBanner;
    private Button connectBtn;

    private String pendingDraft;
    private boolean openCapture;
    private String mainAction, mainId;
    private boolean busy;
    private String lastError;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        edgeToEdge();
        setContentView(R.layout.connect);

        boolean night = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
        WindowInsetsController ctrl = getWindow().getInsetsController();
        if (ctrl != null) {
            int light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            ctrl.setSystemBarsAppearance(night ? 0 : light, light);
        }

        View scroll = findViewById(R.id.connect_scroll);
        View content = findViewById(R.id.connect_content);
        View card = findViewById(R.id.connect_card);
        serverInput = findViewById(R.id.input_server);
        errorView = findViewById(R.id.connect_error);
        hintBanner = findViewById(R.id.connect_hint_banner);
        connectBtn = findViewById(R.id.btn_connect);

        float den = getResources().getDisplayMetrics().density;
        int padH = Math.round(28 * den);
        int padV = Math.round(32 * den);
        int maxCardPx = Math.round(420 * den);
        if (getResources().getDisplayMetrics().widthPixels > maxCardPx + padH * 2) {
            ViewGroup.LayoutParams clp = card.getLayoutParams();
            clp.width = maxCardPx;
            card.setLayoutParams(clp);
        }

        scroll.setOnApplyWindowInsetsListener((v, in) -> {
            Insets bars = in.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            int ime = in.getInsets(WindowInsets.Type.ime()).bottom;
            content.setPadding(padH + bars.left, padV + bars.top,
                    padH + bars.right, padV + Math.max(bars.bottom, ime));
            return WindowInsets.CONSUMED;
        });

        Intent intent = getIntent();
        if (state != null) {
            pendingDraft = state.getString("pendingDraft");
            openCapture = state.getBoolean("openCapture", false);
            mainAction = state.getString("mainAction");
            mainId = state.getString("mainId");
            lastError = state.getString("lastError");
            if (state.containsKey("input")) serverInput.setText(state.getString("input", ""));
        } else {
            if (intent != null) {
                pendingDraft = intent.getStringExtra(EXTRA_PENDING_DRAFT);
                openCapture = intent.getBooleanExtra(EXTRA_OPEN_CAPTURE, false);
                mainAction = intent.getStringExtra(EXTRA_MAIN_ACTION);
                mainId = intent.getStringExtra(EXTRA_MAIN_ID);
            }
            String prefill = intent == null ? null : intent.getStringExtra(EXTRA_PREFILL);
            if (prefill == null || prefill.trim().isEmpty()) {
                String current = Config.site(this);
                prefill = current != null ? current : Config.prefillSite(this);
            }
            if (prefill != null && !prefill.isEmpty()) {
                serverInput.setText(prefill);
                serverInput.setSelection(prefill.length());
            }
        }

        if (pendingDraft != null || openCapture) {
            hintBanner.setVisibility(View.VISIBLE);
        }
        if (lastError != null && !lastError.isEmpty()) showError(lastError);

        connectBtn.setOnClickListener(v -> submit());
        serverInput.setOnEditorActionListener((v, actionId, event) -> {
            if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE) {
                submit();
                return true;
            }
            return false;
        });
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent == null) return;
        String draft = intent.getStringExtra(EXTRA_PENDING_DRAFT);
        if (draft != null) pendingDraft = draft;
        if (intent.getBooleanExtra(EXTRA_OPEN_CAPTURE, false)) openCapture = true;
        String act = intent.getStringExtra(EXTRA_MAIN_ACTION);
        if (act != null) {
            mainAction = act;
            mainId = intent.getStringExtra(EXTRA_MAIN_ID);
        }
        String prefill = intent.getStringExtra(EXTRA_PREFILL);
        if (prefill != null && !prefill.trim().isEmpty()) {
            serverInput.setText(prefill.trim());
            serverInput.setSelection(serverInput.getText().length());
            clearError();
        }
        if (pendingDraft != null || openCapture) hintBanner.setVisibility(View.VISIBLE);
    }

    @SuppressWarnings("deprecation")
    private void edgeToEdge() {
        getWindow().setDecorFitsSystemWindows(false);
    }

    @Override protected void onSaveInstanceState(Bundle b) {
        super.onSaveInstanceState(b);
        b.putString("pendingDraft", pendingDraft);
        b.putBoolean("openCapture", openCapture);
        b.putString("mainAction", mainAction);
        b.putString("mainId", mainId);
        b.putString("lastError", lastError);
        b.putString("input", serverInput.getText().toString());
    }

    private void submit() {
        if (busy) return;
        clearError();
        Config.ParsedOrigin parsed = Config.parseServerInput(serverInput.getText().toString());
        if ("invalid".equals(parsed.errorKind)) {
            showError(getString(R.string.connect_err_invalid));
            return;
        }
        if ("https_required".equals(parsed.errorKind)) {
            showError(getString(R.string.connect_err_https_required));
            return;
        }
        if (parsed.isHttp) {
            new AlertDialog.Builder(this)
                    .setTitle(R.string.http_confirm_title)
                    .setMessage(R.string.http_confirm_message)
                    .setPositiveButton(R.string.http_confirm_continue, (d, w) -> probe(parsed.origin))
                    .setNegativeButton(R.string.action_cancel, null)
                    .show();
            return;
        }
        probe(parsed.origin);
    }

    private void probe(String origin) {
        setBusy(true);
        new Thread(() -> {
            String err = checkState(origin);
            runOnUiThread(() -> {
                if (isDestroyed()) return;
                setBusy(false);
                if (err != null) {
                    showError(err);
                    return;
                }
                onConnected(origin);
            });
        }, "hostnotes-probe").start();
    }

    private String checkState(String origin) {
        HttpURLConnection h = null;
        try {
            h = Config.openConnection(origin + "/api/state", Config.PROBE_TIMEOUT);
            h.setRequestMethod("GET");
            int code = h.getResponseCode();
            if (code >= 500) return getString(R.string.connect_err_http, code);
            if (code != 200) return getString(R.string.connect_err_not_hostnotes);
            String body;
            try (InputStream in = h.getInputStream()) {
                body = Config.readStream(in, 16384);
            }
            JSONObject obj = new JSONObject(body);
            if (!"hostnotes".equals(obj.optString("app", ""))) {
                return getString(R.string.connect_err_not_hostnotes);
            }
            return null;
        } catch (Throwable t) {
            if (isCertificateError(t)) return getString(R.string.connect_err_cert);
            if (t instanceof IOException) return getString(R.string.connect_err_unreachable);
            return getString(R.string.connect_err_not_hostnotes);
        } finally {
            if (h != null) h.disconnect();
        }
    }

    private static boolean isCertificateError(Throwable t) {
        for (Throwable cur = t; cur != null; cur = cur.getCause()) {
            if (cur instanceof SSLException
                    || cur instanceof CertificateException
                    || cur instanceof CertPathValidatorException) {
                return true;
            }
        }
        return false;
    }

    private void onConnected(String origin) {
        String prev = Config.site(this);
        if (prev != null && !prev.equals(origin)) {
            Config.clearServerState(this, null);
        }
        Config.setSite(this, origin);
        NotesWidget.render(this);
        Queue.refreshNotifications(getApplicationContext());
        Queue.kickIfPending(getApplicationContext());

        Intent mainIntent = new Intent(this, Main.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (mainAction != null) {
            mainIntent.putExtra("action", mainAction);
            if (Config.validId(mainId)) mainIntent.putExtra("id", mainId);
        }

        if (pendingDraft != null || openCapture) {
            Intent capIntent = new Intent(this, Capture.class);
            if (pendingDraft != null) capIntent.putExtra(Capture.EXTRA_STAGED_DRAFT, pendingDraft);
            startActivities(new Intent[]{mainIntent, capIntent});
        } else {
            startActivity(mainIntent);
        }
        finish();
    }

    private void setBusy(boolean b) {
        busy = b;
        connectBtn.setEnabled(!b);
        connectBtn.setAlpha(b ? 0.55f : 1f);
        connectBtn.setText(b ? R.string.connect_connecting : R.string.connect_button);
        serverInput.setEnabled(!b);
    }

    private void showError(String msg) {
        lastError = msg;
        errorView.setText(msg);
        errorView.setVisibility(View.VISIBLE);
    }

    private void clearError() {
        lastError = null;
        errorView.setText("");
        errorView.setVisibility(View.GONE);
    }
}
