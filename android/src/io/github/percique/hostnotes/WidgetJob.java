package io.github.percique.hostnotes;

import android.app.job.JobParameters;
import android.app.job.JobService;
import android.content.Context;
import java.io.InputStream;
import java.net.HttpURLConnection;
import org.json.JSONArray;
import org.json.JSONObject;

public class WidgetJob extends JobService {
    @Override public boolean onStartJob(JobParameters params) {
        new Thread(() -> {
            fetch(getApplicationContext());
            NotesWidget.render(getApplicationContext());
            jobFinished(params, false);
        }, "hostnotes-widget").start();
        return true;
    }

    @Override public boolean onStopJob(JobParameters params) { return false; }

    static void fetch(Context c) {
        String origin = Config.site(c);
        if (origin == null) {
            NotesWidget.clearCacheOnly(c);
            return;
        }
        String cookie = Config.sessionCookie(c);
        if (cookie == null) {
            c.getSharedPreferences(NotesWidget.PREFS, 0).edit()
                    .putBoolean(NotesWidget.KEY_AUTH, false)
                    .putString(NotesWidget.KEY_NOTES, "[]")
                    .commit();
            return;
        }

        HttpURLConnection h = null;
        try {
            h = Config.openConnection(origin + "/api/recent?limit=8", Config.HTTP_TIMEOUT);
            h.setRequestProperty("Cookie", cookie);

            int code = h.getResponseCode();
            if (code == 401) {
                if (origin.equals(Config.site(c))) {
                    c.getSharedPreferences(NotesWidget.PREFS, 0).edit()
                            .putBoolean(NotesWidget.KEY_AUTH, false)
                            .putString(NotesWidget.KEY_NOTES, "[]")
                            .commit();
                }
                return;
            }
            if (code != 200) return; // Offline or server error: keep the cached list quietly

            String body;
            try (InputStream in = h.getInputStream()) {
                body = Config.readStream(in, 262_144);
            }
            JSONArray raw = new JSONArray(body);
            JSONArray compact = new JSONArray();
            int limit = Math.min(8, raw.length());
            for (int i = 0; i < limit; i++) {
                JSONObject n = raw.optJSONObject(i);
                if (n == null) continue;
                String id = n.optString("id", "");
                if (!Config.validId(id)) continue;
                JSONObject row = new JSONObject();
                row.put("id", id);
                row.put("title", n.optString("title", ""));
                row.put("folder", Config.sanitizeFolder(n.optString("folder", "")));
                row.put("updated", n.optLong("updated", 0));
                row.put("pinned", n.optBoolean("pinned", false));
                compact.put(row);
            }
            if (origin.equals(Config.site(c))) {
                c.getSharedPreferences(NotesWidget.PREFS, 0).edit()
                        .putBoolean(NotesWidget.KEY_AUTH, true)
                        .putString(NotesWidget.KEY_NOTES, compact.toString())
                        .commit();
                Folders.fetch(c);
            }
        } catch (Exception ignored) {
            // Offline: preserve cached notes
        } finally {
            if (h != null) h.disconnect();
        }
    }
}
