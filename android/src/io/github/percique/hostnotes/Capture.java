package io.github.percique.hostnotes;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.*;
import android.content.res.Configuration;
import android.database.Cursor;
import android.graphics.Insets;
import android.net.Uri;
import android.os.*;
import android.provider.OpenableColumns;
import android.text.Editable;
import android.text.TextWatcher;
import android.view.*;
import android.webkit.MimeTypeMap;
import android.widget.*;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import java.io.*;
import java.util.*;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.json.*;

/** Translucent quick-capture bottom sheet floating over the current app. */
public class Capture extends Activity {
    /** Non-exported entry point for editing a permanently rejected queued item from its notification. */
    public static class Internal extends Capture {}

    /** Folder input that displays cached suggestions even when the field is empty. */
    public static class FolderInput extends AutoCompleteTextView {
        public FolderInput(Context c, android.util.AttributeSet a) { super(c, a); }
        @Override public boolean enoughToFilter() { return true; }
    }

    static final String EXTRA_STAGED_DRAFT = "staged_draft";
    private static final String PREFS = "capture";
    private static final String KEY_LAST_FOLDER = "last_folder";

    private View sheet;
    private TextView sheetTitle, errBanner, attachInfo, attachClear, folderClear;
    private View attachRow;
    private EditText textEdit;
    private AutoCompleteTextView folderEdit;
    private FolderAdapter folderAdapter;
    private Button saveBtn, deleteBtn;

    private String draftId;
    private String editingQueueId;
    private String errorText;
    private final ArrayList<String> stagedSpecs = new ArrayList<>(); // "file|name"
    private boolean staging, saving, imeShown, intentConsumed;
    private Object backCallback;

    static void clearLastFolder(Context c) {
        c.getSharedPreferences(PREFS, 0).edit().remove(KEY_LAST_FOLDER).apply();
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);

        // If no server is configured yet, stage incoming text/photos first so nothing is lost, then open Connect
        if (!Config.hasServer(this) && !(this instanceof Internal)) {
            stageAndRedirectToConnect(getIntent());
            return;
        }

        edgeToEdge();
        setContentView(R.layout.capture);
        boolean night = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
        WindowInsetsController barCtrl = getWindow().getInsetsController();
        if (barCtrl != null) {
            int lightNav = WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            barCtrl.setSystemBarsAppearance(night ? 0 : lightNav, lightNav);
        }

        View scrim = findViewById(R.id.scrim);
        sheet = findViewById(R.id.sheet);
        sheetTitle = findViewById(R.id.sheet_title);
        errBanner = findViewById(R.id.err_banner);
        attachRow = findViewById(R.id.attach_row);
        attachInfo = findViewById(R.id.attach_info);
        attachClear = findViewById(R.id.attach_clear);
        textEdit = findViewById(R.id.input_text);
        folderEdit = findViewById(R.id.input_folder);
        folderClear = findViewById(R.id.folder_clear);
        saveBtn = findViewById(R.id.btn_save);
        deleteBtn = findViewById(R.id.btn_delete);

        float den = getResources().getDisplayMetrics().density;
        int padH = Math.round(18 * den);
        int padTop = Math.round(10 * den);
        int padBot = Math.round(14 * den);
        scrim.setOnApplyWindowInsetsListener((v, in) -> {
            Insets bars = in.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            int ime = in.getInsets(WindowInsets.Type.ime()).bottom;
            FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) sheet.getLayoutParams();
            lp.topMargin = bars.top + Math.round(24 * den);
            sheet.setLayoutParams(lp);
            sheet.setPadding(padH + bars.left, padTop, padH + bars.right, padBot + Math.max(bars.bottom, ime));
            return WindowInsets.CONSUMED;
        });

        scrim.setOnClickListener(v -> tryDismiss());
        saveBtn.setOnClickListener(v -> save());
        deleteBtn.setOnClickListener(v -> confirmDeleteFailed());
        attachClear.setOnClickListener(v -> clearAttachments());
        folderClear.setOnClickListener(v -> {
            folderEdit.setText("");
            folderEdit.requestFocus();
            showFolderDropdown();
        });

        folderAdapter = new FolderAdapter(this, Folders.cached(this));
        folderEdit.setAdapter(folderAdapter);
        folderEdit.setDropDownBackgroundResource(R.drawable.dropdown_bg);
        folderEdit.setOnFocusChangeListener((v, hasFocus) -> {
            if (hasFocus) showFolderDropdown();
        });
        folderEdit.setOnClickListener(v -> showFolderDropdown());
        folderEdit.setOnItemClickListener((p, v, pos, id) -> folderEdit.dismissDropDown());
        folderEdit.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                syncFolderClear();
                if (folderEdit.hasFocus() && !folderEdit.isPerformingCompletion()) showFolderDropdown();
            }
        });

        textEdit.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) { syncButtons(); }
        });

        if (Build.VERSION.SDK_INT >= 33) {
            backCallback = (OnBackInvokedCallback) this::tryDismiss;
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, (OnBackInvokedCallback) backCallback);
        }

        if (state != null) {
            draftId = state.getString("draftId", UUID.randomUUID().toString());
            editingQueueId = state.getString("editingQueueId");
            errorText = state.getString("errorText");
            intentConsumed = state.getBoolean("intentConsumed", true);
            ArrayList<String> saved = state.getStringArrayList("stagedSpecs");
            if (saved != null) stagedSpecs.addAll(saved);
            if (state.containsKey("text")) textEdit.setText(state.getString("text", ""));
            if (state.containsKey("folder")) folderEdit.setText(state.getString("folder", ""), false);
            applyBannerUi();
        } else {
            draftId = UUID.randomUUID().toString();
            cleanOldDrafts();
            if (!loadFailedFromIntent(getIntent())) {
                folderEdit.setText(getSharedPreferences(PREFS, 0).getString(KEY_LAST_FOLDER, ""), false);
                if (!loadStagedDraft(getIntent())) {
                    consumeIntent(getIntent());
                }
                applyBannerUi();
            }
            intentConsumed = true;
        }

        Folders.refreshAsync(getApplicationContext(), () -> runOnUiThread(() -> {
            if (isDestroyed()) return;
            folderAdapter.replaceAll(Folders.cached(this));
            if (folderEdit.hasFocus() && folderAdapter.getCount() > 0) showFolderDropdown();
        }));

        updateAttachUi();
        syncFolderClear();
        syncButtons();

        textEdit.requestFocus();
        textEdit.setSelection(textEdit.getText().length());
        textEdit.post(this::showKeyboard);
    }

    /** Preserves shared text and photos in private storage before redirecting to Connect. */
    private void stageAndRedirectToConnect(Intent incoming) {
        String sharedText = extractSharedText(incoming);
        List<Uri> uris = isImageShare(incoming) ? extractImageUris(incoming) : Collections.emptyList();
        if (sharedText == null && uris.isEmpty()) {
            startActivity(new Intent(this, Connect.class).putExtra(Connect.EXTRA_OPEN_CAPTURE, true));
            finish();
            return;
        }
        String pendingId = UUID.randomUUID().toString();
        File pendingDir = new File(new File(getFilesDir(), "pending_share"), pendingId);
        List<Uri> take = uris.size() > Config.MAX_IMAGES
                ? new ArrayList<>(uris.subList(0, Config.MAX_IMAGES)) : new ArrayList<>(uris);
        boolean capped = uris.size() > Config.MAX_IMAGES;

        new Thread(() -> {
            pendingDir.mkdirs();
            JSONArray imgArr = new JSONArray();
            ContentResolver cr = getContentResolver();
            int skippedSize = 0, failedCopy = 0;
            for (int idx = 0; idx < take.size(); idx++) {
                Uri uri = take.get(idx);
                String origName = resolveName(cr, uri, idx);
                String localFile = idx + "_" + System.nanoTime() + extOf(origName);
                File dst = new File(pendingDir, localFile);
                int res = copyWithLimit(cr, uri, dst, Config.MAX_IMAGE_BYTES);
                if (res == 0) {
                    try {
                        JSONObject io = new JSONObject();
                        io.put("file", localFile);
                        io.put("name", origName);
                        imgArr.put(io);
                    } catch (JSONException ignored) {
                    }
                } else {
                    dst.delete();
                    if (res == 1) skippedSize++;
                    else failedCopy++;
                }
            }
            try {
                JSONObject meta = new JSONObject();
                meta.put("text", sharedText == null ? "" : sharedText);
                meta.put("images", imgArr);
                Config.writeAtomic(new File(pendingDir, "draft.json"), meta.toString());
            } catch (Exception ignored) {
            }
            int finalSkipped = skippedSize, finalFailed = failedCopy;
            runOnUiThread(() -> {
                if (capped) Toast.makeText(getApplicationContext(), R.string.toast_max_photos, Toast.LENGTH_SHORT).show();
                if (finalSkipped > 0) {
                    Toast.makeText(getApplicationContext(), R.string.toast_photo_too_large, Toast.LENGTH_LONG).show();
                } else if (finalFailed > 0) {
                    Toast.makeText(getApplicationContext(), R.string.toast_photo_read_failed, Toast.LENGTH_SHORT).show();
                }
                startActivity(new Intent(this, Connect.class).putExtra(Connect.EXTRA_PENDING_DRAFT, pendingId));
                finish();
            });
        }, "hostnotes-stage-pending").start();
    }

    private boolean loadStagedDraft(Intent i) {
        if (i == null) return false;
        String pendingId = i.getStringExtra(EXTRA_STAGED_DRAFT);
        if (!Config.validId(pendingId)) return false;
        File pendingDir = new File(new File(getFilesDir(), "pending_share"), pendingId);
        File metaFile = new File(pendingDir, "draft.json");
        if (!metaFile.exists()) return false;
        try {
            JSONObject meta = new JSONObject(Config.readText(metaFile));
            String text = meta.optString("text", "");
            if (!text.isEmpty()) textEdit.setText(text);
            JSONArray imgs = meta.optJSONArray("images");
            if (imgs != null && imgs.length() > 0) {
                File targetDir = draftDir();
                targetDir.mkdirs();
                for (int k = 0; k < imgs.length(); k++) {
                    JSONObject io = imgs.optJSONObject(k);
                    if (io == null) continue;
                    String fn = io.optString("file", "");
                    String name = io.optString("name", fn);
                    if (fn.isEmpty()) continue;
                    File src = new File(pendingDir, fn);
                    File dst = new File(targetDir, fn);
                    if (src.exists() && (src.renameTo(dst) || copyPlain(src, dst))) {
                        stagedSpecs.add(fn + "|" + name);
                    }
                }
            }
            Config.deleteTree(pendingDir);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean copyPlain(File src, File dst) {
        byte[] buf = new byte[16384];
        try (InputStream in = new FileInputStream(src); OutputStream out = new FileOutputStream(dst)) {
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            return true;
        } catch (IOException e) {
            return false;
        }
    }

    @Override public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && !imeShown) {
            imeShown = true;
            showKeyboard();
        }
    }

    @SuppressWarnings("deprecation")
    private void edgeToEdge() {
        getWindow().setDecorFitsSystemWindows(false);
    }

    private void showKeyboard() {
        WindowInsetsController ctrl = getWindow().getInsetsController();
        if (ctrl != null) ctrl.show(WindowInsets.Type.ime());
    }

    private void showFolderDropdown() {
        if (isFinishing() || isDestroyed() || folderAdapter == null) return;
        if (folderAdapter.totalSize() == 0) return;
        folderEdit.post(() -> {
            if (!isFinishing() && !isDestroyed() && folderEdit.isAttachedToWindow()) {
                folderAdapter.getFilter().filter(folderEdit.getText(), count -> {
                    if (count > 0 && !isFinishing() && !isDestroyed() && folderEdit.hasFocus()) {
                        int maxH = Math.round(180 * getResources().getDisplayMetrics().density);
                        folderEdit.setDropDownHeight(count <= 4 ? ViewGroup.LayoutParams.WRAP_CONTENT : maxH);
                        folderEdit.showDropDown();
                    }
                });
            }
        });
    }

    private void syncFolderClear() {
        boolean has = folderEdit.getText().length() > 0;
        folderClear.setVisibility(has ? View.VISIBLE : View.GONE);
    }

    @Override protected void onSaveInstanceState(Bundle b) {
        super.onSaveInstanceState(b);
        if (textEdit == null) return;
        b.putString("draftId", draftId);
        b.putString("editingQueueId", editingQueueId);
        b.putString("errorText", errorText);
        b.putBoolean("intentConsumed", intentConsumed);
        b.putStringArrayList("stagedSpecs", new ArrayList<>(stagedSpecs));
        b.putString("text", textEdit.getText().toString());
        b.putString("folder", folderEdit.getText().toString());
    }

    @SuppressWarnings("deprecation")
    @Override public void onBackPressed() { tryDismiss(); }

    // ---- Incoming intents

    private boolean loadFailedFromIntent(Intent i) {
        if (!(this instanceof Internal) || i == null) return false;
        String id = i.getStringExtra("failed_id");
        if (!Config.validId(id)) return false;
        Queue.Item item = Queue.loadItem(this, id);
        if (item == null) return false;
        editingQueueId = item.id;
        errorText = item.error;
        textEdit.setText(item.text);
        folderEdit.setText(item.folder, false);
        for (Queue.Img img : item.images) stagedSpecs.add(img.file + "|" + img.name);
        applyBannerUi();
        return true;
    }

    private void applyBannerUi() {
        if (editingQueueId != null) {
            sheetTitle.setText(R.string.capture_failed_title);
            deleteBtn.setVisibility(View.VISIBLE);
            errBanner.setVisibility(View.VISIBLE);
            String reason = errorText == null || errorText.isEmpty()
                    ? getString(R.string.capture_rejected_fallback) : errorText;
            errBanner.setText(getString(R.string.capture_rejected_prefix, reason));
            return;
        }
        Queue.OtherSummary other = Queue.otherServerItems(this);
        if (other.count > 0) {
            errBanner.setVisibility(View.VISIBLE);
            if (other.singleOrigin != null) {
                errBanner.setText(getResources().getQuantityString(
                        R.plurals.capture_other_server_banner, other.count, other.count, other.singleOrigin));
            } else {
                errBanner.setText(getResources().getQuantityString(
                        R.plurals.capture_other_servers_banner, other.count, other.count));
            }
        }
    }

    private static boolean isImageShare(Intent i) {
        if (i == null) return false;
        String act = i.getAction();
        String type = i.getType();
        return (Intent.ACTION_SEND.equals(act) || Intent.ACTION_SEND_MULTIPLE.equals(act))
                && type != null && type.startsWith("image/");
    }

    private static String extractSharedText(Intent i) {
        if (i == null) return null;
        String act = i.getAction();
        if (Intent.ACTION_PROCESS_TEXT.equals(act)) {
            CharSequence cs = i.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT);
            return cs != null && cs.length() > 0 ? cs.toString() : null;
        }
        if (Intent.ACTION_SEND.equals(act) || Intent.ACTION_SEND_MULTIPLE.equals(act)) {
            String subj = trimOrNull(i.getStringExtra(Intent.EXTRA_SUBJECT));
            CharSequence bodyCs = i.getCharSequenceExtra(Intent.EXTRA_TEXT);
            String body = bodyCs == null ? null : bodyCs.toString().trim();
            if (subj != null && body != null && !body.isEmpty()) {
                return body.startsWith(subj) ? body : subj + "\n\n" + body;
            }
            if (body != null && !body.isEmpty()) return body;
            return subj;
        }
        return null;
    }

    private void consumeIntent(Intent i) {
        if (i == null) return;
        String text = extractSharedText(i);
        if (text != null && !text.isEmpty()) textEdit.setText(text);
        if (isImageShare(i)) {
            List<Uri> uris = extractImageUris(i);
            if (!uris.isEmpty()) stageImages(uris);
        }
    }

    @SuppressWarnings("deprecation")
    private List<Uri> extractImageUris(Intent i) {
        LinkedHashSet<Uri> out = new LinkedHashSet<>();
        if (Intent.ACTION_SEND_MULTIPLE.equals(i.getAction())) {
            ArrayList<Uri> list = i.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) {
                for (Uri u : list) addContentUri(out, u);
            }
        } else {
            Uri u = i.getParcelableExtra(Intent.EXTRA_STREAM);
            addContentUri(out, u);
        }
        if (i.getClipData() != null) {
            ClipData cd = i.getClipData();
            for (int k = 0; k < cd.getItemCount(); k++) addContentUri(out, cd.getItemAt(k).getUri());
        }
        return new ArrayList<>(out);
    }

    private static void addContentUri(Collection<Uri> out, Uri u) {
        // Only accept content:// URIs; reject external file:// URIs
        if (u != null && "content".equals(u.getScheme())) out.add(u);
    }

    private File draftDir() {
        return new File(new File(getFilesDir(), "drafts"), draftId);
    }

    private void stageImages(List<Uri> uris) {
        staging = true;
        syncButtons();
        attachRow.setVisibility(View.VISIBLE);
        attachInfo.setText(R.string.capture_loading_photos);
        attachClear.setVisibility(View.GONE);

        boolean capped = uris.size() > Config.MAX_IMAGES;
        List<Uri> take = capped ? new ArrayList<>(uris.subList(0, Config.MAX_IMAGES)) : new ArrayList<>(uris);
        File dir = draftDir();

        new Thread(() -> {
            dir.mkdirs();
            List<String> added = new ArrayList<>();
            int skippedSize = 0, failedCopy = 0;
            ContentResolver cr = getContentResolver();

            for (int idx = 0; idx < take.size(); idx++) {
                Uri uri = take.get(idx);
                String origName = resolveName(cr, uri, idx);
                String safeExt = extOf(origName);
                String localFile = idx + "_" + System.nanoTime() + safeExt;
                File dst = new File(dir, localFile);
                int res = copyWithLimit(cr, uri, dst, Config.MAX_IMAGE_BYTES);
                if (res == 0) {
                    added.add(localFile + "|" + origName);
                } else {
                    dst.delete();
                    if (res == 1) skippedSize++;
                    else failedCopy++;
                }
            }

            int finalSkipped = skippedSize, finalFailed = failedCopy;
            runOnUiThread(() -> {
                if (isDestroyed()) return;
                staging = false;
                stagedSpecs.addAll(added);
                updateAttachUi();
                syncButtons();
                if (capped) Toast.makeText(this, R.string.toast_max_photos, Toast.LENGTH_SHORT).show();
                if (finalSkipped > 0) {
                    Toast.makeText(this, R.string.toast_photo_too_large, Toast.LENGTH_LONG).show();
                } else if (finalFailed > 0) {
                    Toast.makeText(this, R.string.toast_photo_read_failed, Toast.LENGTH_SHORT).show();
                }
            });
        }, "hostnotes-stage").start();
    }

    /** 0 = ok, 1 = over 50 MB limit, 2 = read error. */
    private static int copyWithLimit(ContentResolver cr, Uri uri, File dst, long limit) {
        try (InputStream in = cr.openInputStream(uri); OutputStream out = new FileOutputStream(dst)) {
            if (in == null) return 2;
            byte[] buf = new byte[16384];
            long total = 0;
            int n;
            while ((n = in.read(buf)) > 0) {
                total += n;
                if (total > limit) return 1;
                out.write(buf, 0, n);
            }
            return total > 0 ? 0 : 2;
        } catch (Exception e) {
            return 2;
        }
    }

    private static String resolveName(ContentResolver cr, Uri uri, int idx) {
        String name = null;
        try (Cursor cur = cr.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cur != null && cur.moveToFirst()) name = cur.getString(0);
        } catch (Exception ignored) {
        }
        if (name != null) {
            name = name.replace('/', '_').replace('\\', '_').replace('|', '_').trim();
        }
        if (name == null || name.isEmpty()) {
            String mime = cr.getType(uri);
            String ext = mime == null ? null : MimeTypeMap.getSingleton().getExtensionFromMimeType(mime);
            name = "photo_" + (idx + 1) + "." + (ext == null || ext.isEmpty() ? "jpg" : ext);
        }
        return name;
    }

    private static String extOf(String name) {
        int dot = name.lastIndexOf('.');
        if (dot > 0 && name.length() - dot <= 8) {
            String ext = name.substring(dot).toLowerCase(Locale.ROOT);
            if (ext.matches("\\.[a-z0-9]+")) return ext;
        }
        return ".jpg";
    }

    private void clearAttachments() {
        stagedSpecs.clear();
        if (editingQueueId == null) Config.deleteTree(draftDir());
        updateAttachUi();
        syncButtons();
    }

    private void updateAttachUi() {
        if (stagedSpecs.isEmpty()) {
            attachRow.setVisibility(View.GONE);
            return;
        }
        attachRow.setVisibility(View.VISIBLE);
        attachClear.setVisibility(View.VISIBLE);
        int n = stagedSpecs.size();
        attachInfo.setText(getResources().getQuantityString(R.plurals.capture_photos_count, n, n));
    }

    private void syncButtons() {
        boolean hasContent = !textEdit.getText().toString().trim().isEmpty() || !stagedSpecs.isEmpty();
        boolean enabled = !staging && !saving && hasContent;
        saveBtn.setEnabled(enabled);
        saveBtn.setAlpha(enabled ? 1f : 0.45f);
    }

    // ---- Save & dismiss

    private void save() {
        if (staging || saving) return;
        String origin = Config.site(this);
        if (origin == null) {
            startActivity(new Intent(this, Connect.class).putExtra(Connect.EXTRA_OPEN_CAPTURE, true));
            finish();
            return;
        }
        String text = textEdit.getText().toString();
        String folder = Config.sanitizeFolder(folderEdit.getText().toString());
        if (text.trim().isEmpty() && stagedSpecs.isEmpty()) return;

        int estLen = text.length() + stagedSpecs.size() * 80;
        if (estLen > Config.MAX_TEXT) {
            Toast.makeText(this, R.string.toast_text_too_long, Toast.LENGTH_LONG).show();
            return;
        }

        if (editingQueueId == null) {
            getSharedPreferences(PREFS, 0).edit().putString(KEY_LAST_FOLDER, folder).apply();
        }
        Folders.rememberLocal(getApplicationContext(), folder);

        List<Queue.Img> imgs = new ArrayList<>(stagedSpecs.size());
        for (String spec : stagedSpecs) {
            int p = spec.indexOf('|');
            if (p > 0) imgs.add(new Queue.Img(spec.substring(0, p), spec.substring(p + 1), ""));
        }

        saving = true;
        syncButtons();

        Context app = getApplicationContext();
        String existingId = editingQueueId;
        File draft = existingId == null ? draftDir() : null;

        new Thread(() -> {
            String itemId;
            try {
                itemId = Queue.enqueue(app, existingId, origin, text, folder, draft, imgs);
            } catch (IOException e) {
                runOnUiThread(() -> {
                    saving = false;
                    syncButtons();
                    Toast.makeText(this, R.string.toast_save_failed, Toast.LENGTH_SHORT).show();
                });
                return;
            }

            Queue.schedule(app);

            boolean online = Config.hasNetwork(app);
            boolean hasAuth = Config.sessionCookie(app) != null;
            if (!online || !hasAuth) {
                if (!hasAuth) Queue.showAuthNotification(app);
                finishWithToast(getString(R.string.toast_saved_offline));
                return;
            }

            // Try sending immediately without holding the sheet open past 1.2s
            CountDownLatch done = new CountDownLatch(1);
            Queue.Outcome[] res = new Queue.Outcome[1];
            String[] err = new String[1];
            new Thread(() -> {
                res[0] = Queue.sendOne(app, itemId, err);
                done.countDown();
            }, "hostnotes-quick-send").start();

            boolean finished;
            try { finished = done.await(1200, TimeUnit.MILLISECONDS); }
            catch (InterruptedException e) { finished = false; }

            if (finished && res[0] == Queue.Outcome.SENT) {
                finishWithToast(getString(R.string.toast_saved));
            } else if (finished && res[0] == Queue.Outcome.REJECTED) {
                String msg = err[0] != null ? err[0] : getString(R.string.notif_rejected_default);
                finishWithToast(getString(R.string.toast_not_sent, msg));
            } else {
                finishWithToast(getString(R.string.toast_saved_offline));
            }
        }, "hostnotes-enqueue").start();
    }

    private void finishWithToast(String msg) {
        runOnUiThread(() -> {
            Toast.makeText(getApplicationContext(), msg, Toast.LENGTH_SHORT).show();
            finish();
        });
    }

    private void tryDismiss() {
        if (saving || textEdit == null) return;
        if (editingQueueId != null) {
            finish();
            return;
        }
        boolean hasText = !textEdit.getText().toString().trim().isEmpty();
        boolean hasImg = !stagedSpecs.isEmpty();
        if (!hasText && !hasImg) {
            Config.deleteTree(draftDir());
            finish();
            return;
        }
        new AlertDialog.Builder(this)
                .setTitle(R.string.discard_title)
                .setMessage(hasText ? R.string.discard_text_body : R.string.discard_photo_body)
                .setPositiveButton(R.string.action_discard, (d, w) -> {
                    Config.deleteTree(draftDir());
                    finish();
                })
                .setNegativeButton(R.string.action_stay, null)
                .show();
    }

    private void confirmDeleteFailed() {
        if (editingQueueId == null || saving) return;
        new AlertDialog.Builder(this)
                .setTitle(R.string.delete_queued_title)
                .setMessage(R.string.delete_queued_body)
                .setPositiveButton(R.string.action_delete, (d, w) -> {
                    Queue.deleteItem(getApplicationContext(), editingQueueId);
                    finish();
                })
                .setNegativeButton(R.string.action_cancel, null)
                .show();
    }

    private void cleanOldDrafts() {
        File drafts = new File(getFilesDir(), "drafts");
        File pending = new File(getFilesDir(), "pending_share");
        new Thread(() -> {
            long cutoff = System.currentTimeMillis() - 7L * 24L * 3600L * 1000L;
            for (File root : new File[]{drafts, pending}) {
                File[] items = root.listFiles();
                if (items == null) continue;
                for (File f : items) {
                    if (!f.getName().equals(draftId) && f.lastModified() < cutoff) Config.deleteTree(f);
                }
            }
        }, "hostnotes-draft-gc").start();
    }

    private static String trimOrNull(String s) {
        if (s == null) return null;
        String t = s.trim();
        return t.isEmpty() ? null : t;
    }

    /** Case-insensitive substring suggestions adapter for cached folders. */
    private static final class FolderAdapter extends ArrayAdapter<String> {
        private final List<String> all = new ArrayList<>();
        private final List<String> visible = new ArrayList<>();

        FolderAdapter(Context c, List<String> initial) {
            super(c, R.layout.folder_item, android.R.id.text1);
            all.addAll(initial);
            visible.addAll(initial);
        }

        int totalSize() { return all.size(); }

        void replaceAll(List<String> next) {
            all.clear();
            all.addAll(next);
            visible.clear();
            visible.addAll(next);
            notifyDataSetChanged();
        }

        @Override public int getCount() { return visible.size(); }
        @Override public String getItem(int pos) { return visible.get(pos); }

        @Override public Filter getFilter() {
            return new Filter() {
                @Override protected FilterResults performFiltering(CharSequence constraint) {
                    String q = constraint == null ? "" : constraint.toString().trim().toLowerCase(Locale.ROOT);
                    List<String> pref = new ArrayList<>();
                    List<String> sub = new ArrayList<>();
                    List<String> snap = new ArrayList<>(all);
                    if (q.isEmpty()) {
                        pref.addAll(snap);
                    } else {
                        for (String p : snap) {
                            String low = p.toLowerCase(Locale.ROOT);
                            if (low.startsWith(q)) pref.add(p);
                            else if (low.contains(q)) sub.add(p);
                        }
                        pref.addAll(sub);
                    }
                    FilterResults r = new FilterResults();
                    r.values = pref;
                    r.count = pref.size();
                    return r;
                }

                @SuppressWarnings("unchecked")
                @Override protected void publishResults(CharSequence constraint, FilterResults results) {
                    visible.clear();
                    if (results != null && results.values instanceof List) {
                        visible.addAll((List<String>) results.values);
                    }
                    notifyDataSetChanged();
                }
            };
        }
    }
}
