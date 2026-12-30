package io.github.percique.hostnotes;

import android.Manifest;
import android.app.*;
import android.app.job.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.os.Build;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import org.json.*;

/** Durable local capture queue bound to the origin each note was created for. */
final class Queue {
    static final int JOB_ID = 10;
    private static final String CHANNEL = "queue";
    private static final int NOTIF_AUTH = 101;
    private static final int NOTIF_FAIL = 102;
    private static final int NOTIF_OTHER = 103;
    private static final String PREFS = "queue";

    private static final Object LOCK = new Object();
    private static final Object UPLOAD_LOCK = new Object();

    enum Outcome { SENT, QUEUED, AUTH_NEEDED, REJECTED, WRONG_ORIGIN }

    static final class Img {
        String file;
        String name;
        String uploadedPath;

        Img(String file, String name, String uploadedPath) {
            this.file = file;
            this.name = name;
            this.uploadedPath = uploadedPath == null ? "" : uploadedPath;
        }
    }

    static final class Item {
        String id;
        String origin = "";
        String text = "";
        String folder = "";
        List<Img> images = new ArrayList<>();
        long created;
        String status = "pending"; // pending | failed
        String error = "";
    }

    static final class OtherSummary {
        final int count;
        final String singleOrigin;

        OtherSummary(int count, String singleOrigin) {
            this.count = count;
            this.singleOrigin = singleOrigin;
        }
    }

    private static File rootDir(Context c) {
        return new File(c.getFilesDir(), "queue");
    }

    static File itemDir(Context c, String id) {
        return new File(rootDir(c), id);
    }

    static String enqueue(Context c, String existingId, String origin, String text, String folder,
                          File draftDir, List<Img> stagedImages) throws IOException {
        if (origin == null || origin.isEmpty()) throw new IOException("missing origin");
        String cleanFolder = Config.sanitizeFolder(folder);
        synchronized (LOCK) {
            String id = (existingId != null && Config.validId(existingId))
                    ? existingId : UUID.randomUUID().toString();
            File dir = itemDir(c, id);
            if (!dir.exists() && !dir.mkdirs()) throw new IOException("queue dir");

            Item item;
            if (existingId != null && Config.validId(existingId)) {
                item = loadItemLocked(c, id);
                if (item == null) {
                    item = new Item();
                    item.id = id;
                    item.origin = origin;
                    item.created = System.currentTimeMillis();
                }
                if (item.origin == null || item.origin.isEmpty()) item.origin = origin;
                item.text = text == null ? "" : text;
                item.folder = cleanFolder;
                item.status = "pending";
                item.error = "";
                if (stagedImages != null) {
                    Set<String> keep = new HashSet<>();
                    for (Img img : stagedImages) keep.add(img.file);
                    Iterator<Img> it = item.images.iterator();
                    while (it.hasNext()) {
                        Img cur = it.next();
                        if (!keep.contains(cur.file)) {
                            new File(dir, cur.file).delete();
                            it.remove();
                        }
                    }
                }
            } else {
                item = new Item();
                item.id = id;
                item.origin = origin;
                item.text = text == null ? "" : text;
                item.folder = cleanFolder;
                item.created = System.currentTimeMillis();
                item.status = "pending";
                item.error = "";
                if (stagedImages != null && draftDir != null) {
                    for (Img img : stagedImages) {
                        File src = new File(draftDir, img.file);
                        if (!src.exists()) continue;
                        File dst = new File(dir, img.file);
                        if (!src.renameTo(dst)) copyFile(src, dst);
                        item.images.add(new Img(img.file, img.name, ""));
                    }
                }
            }
            saveItemLocked(c, item);
            if (draftDir != null) Config.deleteTree(draftDir);
            return id;
        }
    }

    static Item loadItem(Context c, String id) {
        if (!Config.validId(id)) return null;
        synchronized (LOCK) {
            return loadItemLocked(c, id);
        }
    }

    static void deleteItem(Context c, String id) {
        if (!Config.validId(id)) return;
        synchronized (LOCK) {
            Config.deleteTree(itemDir(c, id));
        }
        refreshNotifications(c);
    }

    static int totalCount(Context c) {
        synchronized (LOCK) {
            return listAllLocked(c).size();
        }
    }

    static int countForOrigin(Context c, String origin) {
        if (origin == null || origin.isEmpty()) return 0;
        int n = 0;
        synchronized (LOCK) {
            for (Item i : listAllLocked(c)) {
                if (origin.equals(i.origin)) n++;
            }
        }
        return n;
    }

    static OtherSummary otherServerItems(Context c) {
        String current = Config.site(c);
        int count = 0;
        LinkedHashSet<String> origins = new LinkedHashSet<>();
        synchronized (LOCK) {
            for (Item i : listAllLocked(c)) {
                if (i.origin == null || i.origin.isEmpty()) continue;
                if (!i.origin.equals(current)) {
                    count++;
                    origins.add(i.origin);
                }
            }
        }
        String single = origins.size() == 1 ? origins.iterator().next() : null;
        return new OtherSummary(count, single);
    }

    static boolean hasPendingForCurrentServer(Context c) {
        String current = Config.site(c);
        if (current == null) return false;
        synchronized (LOCK) {
            for (Item i : listAllLocked(c)) {
                if ("pending".equals(i.status) && current.equals(i.origin)) return true;
            }
            return false;
        }
    }

    static void schedule(Context c) {
        if (!Config.hasServer(c)) return;
        JobScheduler js = c.getSystemService(JobScheduler.class);
        if (js == null) return;
        JobInfo job = new JobInfo.Builder(JOB_ID, new ComponentName(c, UploadJob.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setBackoffCriteria(30_000L, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
                .build();
        js.schedule(job);
    }

    static void kickIfPending(Context c) {
        if (hasPendingForCurrentServer(c)) schedule(c);
        refreshNotifications(c);
    }

    /** Sends one item immediately after Save; strictly checks origin binding. */
    static Outcome sendOne(Context c, String id, String[] outError) {
        synchronized (UPLOAD_LOCK) {
            Item item = loadItem(c, id);
            if (item == null) return Outcome.SENT;
            String current = Config.site(c);
            if (current == null || !current.equals(item.origin)) {
                refreshNotifications(c, false);
                return Outcome.WRONG_ORIGIN;
            }
            Outcome r = uploadItem(c, current, item, outError);
            if (r == Outcome.SENT) {
                Main.notifyRefresh();
                NotesWidget.refreshIfPresent(c);
                Folders.refreshAsync(c, null);
                refreshNotifications(c, false);
            } else if (r == Outcome.AUTH_NEEDED) {
                refreshNotifications(c, true);
            } else if (r == Outcome.REJECTED) {
                refreshNotifications(c, false);
            }
            return r;
        }
    }

    /** Flushes pending items belonging to the currently configured origin only. */
    static boolean flush(Context c) {
        synchronized (UPLOAD_LOCK) {
            String current = Config.site(c);
            if (current == null) {
                refreshNotifications(c, false);
                return false;
            }

            List<Item> pending = new ArrayList<>();
            synchronized (LOCK) {
                for (Item i : listAllLocked(c)) {
                    if ("pending".equals(i.status) && current.equals(i.origin)) pending.add(i);
                }
            }
            if (pending.isEmpty()) {
                refreshNotifications(c, false);
                return false;
            }

            boolean anySent = false, anyTransient = false, authNeeded = false;
            for (Item item : pending) {
                if (!current.equals(Config.site(c))) break;
                Outcome r = uploadItem(c, current, item, null);
                if (r == Outcome.SENT) {
                    anySent = true;
                } else if (r == Outcome.AUTH_NEEDED) {
                    authNeeded = true;
                    break;
                } else if (r == Outcome.QUEUED) {
                    anyTransient = true;
                }
            }

            if (anySent) {
                Main.notifyRefresh();
                NotesWidget.refreshIfPresent(c);
                Folders.refreshAsync(c, null);
            }
            refreshNotifications(c, authNeeded);
            return anyTransient && !authNeeded;
        }
    }

    private static Outcome uploadItem(Context c, String expectedOrigin, Item item, String[] outError) {
        Item fresh = loadItem(c, item.id);
        if (fresh == null) return Outcome.SENT;
        if (!"pending".equals(fresh.status)) return Outcome.REJECTED;
        if (!expectedOrigin.equals(fresh.origin) || !expectedOrigin.equals(Config.site(c))) {
            return Outcome.WRONG_ORIGIN;
        }
        item = fresh;

        String cookie = Config.sessionCookie(c);
        if (cookie == null) return Outcome.AUTH_NEEDED;

        File dir = itemDir(c, item.id);
        for (Img img : item.images) {
            if (img.uploadedPath != null && !img.uploadedPath.isEmpty()) continue;
            if (!expectedOrigin.equals(Config.site(c))) return Outcome.WRONG_ORIGIN;
            File f = new File(dir, img.file);
            if (!f.exists() || f.length() == 0) continue;
            UploadRes ur = uploadAsset(expectedOrigin, cookie, f, img.name);
            if (ur.outcome == Outcome.SENT) {
                img.uploadedPath = ur.value;
                synchronized (LOCK) {
                    try { saveItemLocked(c, item); } catch (IOException ignored) {}
                }
            } else if (ur.outcome == Outcome.REJECTED) {
                markFailed(c, item, ur.value);
                if (outError != null) outError[0] = ur.value;
                return Outcome.REJECTED;
            } else {
                return ur.outcome;
            }
        }

        if (!expectedOrigin.equals(Config.site(c))) return Outcome.WRONG_ORIGIN;

        // Build final text on the fly without mutating item.text so retries never duplicate image links
        StringBuilder sb = new StringBuilder();
        String base = item.text == null ? "" : item.text;
        if (base.trim().isEmpty() && !item.images.isEmpty()) {
            sb.append(c.getString(R.string.photo_default_title));
        } else {
            sb.append(base);
        }
        for (Img img : item.images) {
            if (img.uploadedPath != null && !img.uploadedPath.isEmpty()) {
                if (sb.length() > 0) sb.append("\n\n");
                sb.append("![](").append(img.uploadedPath).append(")");
            }
        }

        UploadRes cr = postCapture(expectedOrigin, cookie, item.id, sb.toString(), item.folder);
        if (cr.outcome == Outcome.SENT) {
            synchronized (LOCK) {
                Config.deleteTree(dir);
            }
            return Outcome.SENT;
        }
        if (cr.outcome == Outcome.REJECTED) {
            markFailed(c, item, cr.value);
            if (outError != null) outError[0] = cr.value;
            return Outcome.REJECTED;
        }
        return cr.outcome;
    }

    private static final class UploadRes {
        final Outcome outcome;
        final String value;
        UploadRes(Outcome o, String v) { outcome = o; value = v; }
    }

    private static UploadRes uploadAsset(String origin, String cookie, File file, String name) {
        HttpURLConnection h = null;
        try {
            String enc = URLEncoder.encode(name == null || name.isEmpty() ? "image.jpg" : name, "UTF-8")
                    .replace("+", "%20");
            h = Config.openConnection(origin + "/api/assets?name=" + enc, Config.HTTP_TIMEOUT);
            h.setRequestMethod("POST");
            h.setDoOutput(true);
            h.setFixedLengthStreamingMode(file.length());
            h.setRequestProperty("Cookie", cookie);
            h.setRequestProperty("Content-Type", "application/octet-stream");

            byte[] buf = new byte[16384];
            try (InputStream in = new FileInputStream(file); OutputStream out = h.getOutputStream()) {
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            }

            int code = h.getResponseCode();
            if (code >= 200 && code < 300) {
                String body;
                try (InputStream in = h.getInputStream()) { body = Config.readStream(in, 16384); }
                String path = new JSONObject(body).optString("path", "").trim();
                if (path.isEmpty()) return new UploadRes(Outcome.QUEUED, "empty path");
                return new UploadRes(Outcome.SENT, path);
            }
            if (code == 401) return new UploadRes(Outcome.AUTH_NEEDED, "");
            if (code == 400 || code == 413) return new UploadRes(Outcome.REJECTED, Config.errorMessage(h, code));
            return new UploadRes(Outcome.QUEUED, "HTTP " + code);
        } catch (Exception e) {
            return new UploadRes(Outcome.QUEUED, "");
        } finally {
            if (h != null) h.disconnect();
        }
    }

    private static UploadRes postCapture(String origin, String cookie, String id, String text, String folder) {
        HttpURLConnection h = null;
        try {
            JSONObject payload = new JSONObject();
            payload.put("id", id);
            payload.put("text", text);
            String cleanFolder = Config.sanitizeFolder(folder);
            if (!cleanFolder.isEmpty()) payload.put("folder", cleanFolder);
            byte[] data = payload.toString().getBytes(StandardCharsets.UTF_8);

            h = Config.openConnection(origin + "/api/capture", Config.HTTP_TIMEOUT);
            h.setRequestMethod("POST");
            h.setDoOutput(true);
            h.setFixedLengthStreamingMode(data.length);
            h.setRequestProperty("Cookie", cookie);
            h.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            try (OutputStream out = h.getOutputStream()) { out.write(data); }

            int code = h.getResponseCode();
            if (code >= 200 && code < 300) {
                try (InputStream in = h.getInputStream()) { Config.readStream(in, 4096); }
                return new UploadRes(Outcome.SENT, "");
            }
            if (code == 401) return new UploadRes(Outcome.AUTH_NEEDED, "");
            if (code == 400 || code == 413) return new UploadRes(Outcome.REJECTED, Config.errorMessage(h, code));
            return new UploadRes(Outcome.QUEUED, "HTTP " + code);
        } catch (Exception e) {
            return new UploadRes(Outcome.QUEUED, "");
        } finally {
            if (h != null) h.disconnect();
        }
    }

    private static void markFailed(Context c, Item item, String error) {
        item.status = "failed";
        item.error = error == null || error.isEmpty() ? c.getString(R.string.notif_rejected_default) : error;
        synchronized (LOCK) {
            try { saveItemLocked(c, item); } catch (IOException ignored) {}
        }
    }

    // ---- Notifications

    static boolean needsNotificationPermission(Context c) {
        SharedPreferences p = c.getSharedPreferences(PREFS, 0);
        if (p.getBoolean("need_notif", false)) return true;
        return totalCount(c) > 0;
    }

    static void showAuthNotification(Context c) {
        refreshNotifications(c, true);
    }

    static void refreshNotifications(Context c) {
        boolean auth = c.getSharedPreferences(PREFS, 0).getBoolean("auth_needed", false);
        refreshNotifications(c, auth);
    }

    private static void refreshNotifications(Context c, boolean authNeeded) {
        String current = Config.site(c);
        int pendingCur = 0;
        List<Item> failedCur = new ArrayList<>();
        int otherCount = 0;
        LinkedHashSet<String> otherOrigins = new LinkedHashSet<>();

        synchronized (LOCK) {
            for (Item i : listAllLocked(c)) {
                if (current != null && current.equals(i.origin)) {
                    if ("failed".equals(i.status)) failedCur.add(i);
                    else pendingCur++;
                } else if (i.origin != null && !i.origin.isEmpty()) {
                    otherCount++;
                    otherOrigins.add(i.origin);
                }
            }
        }

        boolean showAuth = authNeeded && current != null && pendingCur > 0;
        c.getSharedPreferences(PREFS, 0).edit().putBoolean("auth_needed", showAuth).apply();

        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (nm == null) return;

        if (!showAuth) nm.cancel(NOTIF_AUTH);
        if (failedCur.isEmpty()) nm.cancel(NOTIF_FAIL);
        if (otherCount == 0) nm.cancel(NOTIF_OTHER);
        if (!showAuth && failedCur.isEmpty() && otherCount == 0) return;

        if (Build.VERSION.SDK_INT >= 33
                && c.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            c.getSharedPreferences(PREFS, 0).edit().putBoolean("need_notif", true).apply();
            return;
        }
        c.getSharedPreferences(PREFS, 0).edit().putBoolean("need_notif", false).apply();
        ensureChannel(c, nm);

        if (showAuth) {
            PendingIntent pi = PendingIntent.getActivity(c, NOTIF_AUTH,
                    new Intent(c, Main.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            String msg = c.getResources().getQuantityString(R.plurals.notif_auth_body, pendingCur, pendingCur);
            Notification n = new Notification.Builder(c, CHANNEL)
                    .setSmallIcon(R.drawable.ic_notif)
                    .setContentTitle(c.getString(R.string.app_name))
                    .setContentText(msg)
                    .setContentIntent(pi)
                    .setOnlyAlertOnce(true)
                    .setAutoCancel(true)
                    .build();
            nm.notify(NOTIF_AUTH, n);
        }

        if (!failedCur.isEmpty()) {
            Item first = failedCur.get(0);
            Intent intent = new Intent(c, Capture.Internal.class)
                    .putExtra("failed_id", first.id)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            PendingIntent pi = PendingIntent.getActivity(c, NOTIF_FAIL, intent,
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            String title = c.getResources().getQuantityString(
                    R.plurals.notif_failed_title, failedCur.size(), failedCur.size());
            String reason = first.error.isEmpty() ? c.getString(R.string.notif_rejected_default) : first.error;
            String body = c.getString(R.string.notif_failed_body, reason);
            Notification n = new Notification.Builder(c, CHANNEL)
                    .setSmallIcon(R.drawable.ic_notif)
                    .setContentTitle(title)
                    .setContentText(body)
                    .setStyle(new Notification.BigTextStyle().bigText(body))
                    .setContentIntent(pi)
                    .setOnlyAlertOnce(true)
                    .build();
            nm.notify(NOTIF_FAIL, n);
        }

        if (otherCount > 0) {
            Intent intent = new Intent(c, Connect.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            String body;
            if (otherOrigins.size() == 1) {
                String orig = otherOrigins.iterator().next();
                intent.putExtra(Connect.EXTRA_PREFILL, orig);
                body = c.getResources().getQuantityString(
                        R.plurals.notif_other_server_single, otherCount, otherCount, orig);
            } else {
                body = c.getResources().getQuantityString(
                        R.plurals.notif_other_server_multi, otherCount, otherCount);
            }
            PendingIntent pi = PendingIntent.getActivity(c, NOTIF_OTHER, intent,
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            Notification n = new Notification.Builder(c, CHANNEL)
                    .setSmallIcon(R.drawable.ic_notif)
                    .setContentTitle(c.getString(R.string.notif_other_server_title))
                    .setContentText(body)
                    .setStyle(new Notification.BigTextStyle().bigText(body))
                    .setContentIntent(pi)
                    .setOnlyAlertOnce(true)
                    .build();
            nm.notify(NOTIF_OTHER, n);
        }
    }

    private static void ensureChannel(Context c, NotificationManager nm) {
        if (nm.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL,
                    c.getString(R.string.notif_channel_queue),
                    NotificationManager.IMPORTANCE_DEFAULT);
            nm.createNotificationChannel(ch);
        }
    }

    // ---- JSON storage

    private static List<Item> listAllLocked(Context c) {
        List<Item> out = new ArrayList<>();
        File[] dirs = rootDir(c).listFiles();
        if (dirs == null) return out;
        for (File d : dirs) {
            if (!d.isDirectory() || !Config.validId(d.getName())) continue;
            Item item = loadItemLocked(c, d.getName());
            if (item != null) out.add(item);
        }
        out.sort(Comparator.comparingLong(a -> a.created));
        return out;
    }

    private static Item loadItemLocked(Context c, String id) {
        File f = new File(itemDir(c, id), "item.json");
        if (!f.exists()) return null;
        try {
            JSONObject o = new JSONObject(Config.readText(f));
            Item item = new Item();
            item.id = o.optString("id", id);
            item.origin = o.optString("origin", "");
            item.text = o.optString("text", "");
            item.folder = Config.sanitizeFolder(o.optString("folder", ""));
            item.created = o.optLong("created", f.lastModified());
            item.status = o.optString("status", "pending");
            item.error = o.optString("error", "");
            JSONArray ia = o.optJSONArray("images");
            if (ia != null) {
                for (int i = 0; i < ia.length(); i++) {
                    JSONObject io = ia.optJSONObject(i);
                    if (io == null) continue;
                    String fn = io.optString("file", "");
                    if (!fn.isEmpty()) {
                        item.images.add(new Img(fn, io.optString("name", fn), io.optString("uploadedPath", "")));
                    }
                }
            }
            return item;
        } catch (Exception e) {
            return null;
        }
    }

    private static void saveItemLocked(Context c, Item item) throws IOException {
        try {
            JSONObject o = new JSONObject();
            o.put("id", item.id);
            o.put("origin", item.origin == null ? "" : item.origin);
            o.put("text", item.text == null ? "" : item.text);
            o.put("folder", Config.sanitizeFolder(item.folder));
            o.put("created", item.created);
            o.put("status", item.status);
            o.put("error", item.error == null ? "" : item.error);
            JSONArray ia = new JSONArray();
            for (Img img : item.images) {
                JSONObject io = new JSONObject();
                io.put("file", img.file);
                io.put("name", img.name);
                io.put("uploadedPath", img.uploadedPath == null ? "" : img.uploadedPath);
                ia.put(io);
            }
            o.put("images", ia);
            Config.writeAtomic(new File(itemDir(c, item.id), "item.json"), o.toString());
        } catch (JSONException e) {
            throw new IOException(e);
        }
    }

    private static void copyFile(File src, File dst) throws IOException {
        byte[] buf = new byte[16384];
        try (InputStream in = new FileInputStream(src); OutputStream out = new FileOutputStream(dst)) {
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        }
        src.delete();
    }
}
