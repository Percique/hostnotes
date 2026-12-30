package io.github.percique.hostnotes;

import android.content.Context;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.*;

/** Local cache of GET /api/folders for offline folder suggestions. */
final class Folders {
    private static final String PREFS = "folders";
    private static final String KEY_LIST = "list";
    private static final AtomicBoolean FETCHING = new AtomicBoolean(false);

    static List<String> cached(Context c) {
        List<String> out = new ArrayList<>();
        try {
            JSONArray a = new JSONArray(c.getSharedPreferences(PREFS, 0).getString(KEY_LIST, "[]"));
            for (int i = 0; i < a.length(); i++) {
                String p = Config.sanitizeFolder(a.optString(i, ""));
                if (!p.isEmpty()) out.add(p);
            }
        } catch (Exception ignored) {
        }
        return out;
    }

    static void clear(Context c) {
        c.getSharedPreferences(PREFS, 0).edit().clear().commit();
    }

    static void rememberLocal(Context c, String rawFolder) {
        String folder = Config.sanitizeFolder(rawFolder);
        if (folder.isEmpty()) return;
        List<String> list = cached(c);
        for (String existing : list) {
            if (existing.equalsIgnoreCase(folder)) return;
        }
        list.add(0, folder);
        save(c, list);
    }

    static void refreshAsync(Context c, Runnable onUpdated) {
        Context app = c.getApplicationContext();
        if (!Config.hasServer(app)) return;
        if (!FETCHING.compareAndSet(false, true)) return;
        new Thread(() -> {
            try {
                if (fetch(app) && onUpdated != null) onUpdated.run();
            } finally {
                FETCHING.set(false);
            }
        }, "hostnotes-folders").start();
    }

    static boolean fetch(Context c) {
        String origin = Config.site(c);
        if (origin == null) return false;
        String cookie = Config.sessionCookie(c);
        if (cookie == null) return false;
        HttpURLConnection h = null;
        try {
            h = Config.openConnection(origin + "/api/folders", Config.HTTP_TIMEOUT);
            h.setRequestProperty("Cookie", cookie);

            int code = h.getResponseCode();
            if (code == 401) {
                save(c, Collections.emptyList());
                return false;
            }
            if (code != 200) return false;

            String body;
            try (InputStream in = h.getInputStream()) {
                body = Config.readStream(in, 512 * 1024);
            }
            JSONArray arr = new JSONObject(body).optJSONArray("folders");
            if (arr == null) return false;
            LinkedHashSet<String> seen = new LinkedHashSet<>();
            for (int i = 0; i < arr.length(); i++) {
                JSONObject f = arr.optJSONObject(i);
                if (f == null) continue;
                String p = Config.sanitizeFolder(f.optString("path", ""));
                if (!p.isEmpty()) seen.add(p);
            }
            // Only overwrite if the user did not switch servers mid-request
            if (origin.equals(Config.site(c))) {
                save(c, new ArrayList<>(seen));
                return true;
            }
            return false;
        } catch (Exception ignored) {
            return false;
        } finally {
            if (h != null) h.disconnect();
        }
    }

    private static void save(Context c, List<String> paths) {
        JSONArray a = new JSONArray();
        for (String p : paths) a.put(p);
        c.getSharedPreferences(PREFS, 0).edit().putString(KEY_LIST, a.toString()).apply();
    }
}
