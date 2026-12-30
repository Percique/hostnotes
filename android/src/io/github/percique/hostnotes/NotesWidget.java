package io.github.percique.hostnotes;

import android.app.PendingIntent;
import android.app.job.*;
import android.appwidget.*;
import android.content.*;
import android.os.Bundle;
import android.view.View;
import android.widget.RemoteViews;
import org.json.*;

/** Resizable 4x2 home screen widget showing recent notes with light/dark theme and offline cache. */
public class NotesWidget extends AppWidgetProvider {
    static final int JOB_PERIODIC = 20;
    static final int JOB_NOW = 21;
    static final String PREFS = "widget";
    static final String KEY_AUTH = "authed";
    static final String KEY_NOTES = "notes";

    @Override public void onUpdate(Context c, AppWidgetManager m, int[] ids) {
        render(c);
        if (Config.hasServer(c)) {
            schedule(c);
            now(c);
        }
    }

    @Override public void onAppWidgetOptionsChanged(Context c, AppWidgetManager m, int id, Bundle opts) {
        render(c);
    }

    @Override public void onDisabled(Context c) {
        cancelJobs(c);
    }

    static void cancelJobs(Context c) {
        JobScheduler js = c.getSystemService(JobScheduler.class);
        if (js != null) {
            // Cancel only widget jobs; leave UploadJob intact
            js.cancel(JOB_PERIODIC);
            js.cancel(JOB_NOW);
        }
    }

    static void clearCacheOnly(Context c) {
        c.getSharedPreferences(PREFS, 0).edit()
                .putBoolean(KEY_AUTH, false)
                .putString(KEY_NOTES, "[]")
                .commit();
    }

    static void clearCache(Context c) {
        clearCacheOnly(c);
        render(c);
    }

    static boolean hasWidgets(Context c) {
        AppWidgetManager m = AppWidgetManager.getInstance(c);
        return m != null && m.getAppWidgetIds(new ComponentName(c, NotesWidget.class)).length > 0;
    }

    static void schedule(Context c) {
        if (!Config.hasServer(c)) return;
        JobScheduler js = c.getSystemService(JobScheduler.class);
        if (js == null) return;
        if (js.getPendingJob(JOB_PERIODIC) == null) {
            js.schedule(new JobInfo.Builder(JOB_PERIODIC, new ComponentName(c, WidgetJob.class))
                    .setPeriodic(30 * 60 * 1000L)
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .build());
        }
    }

    static void now(Context c) {
        if (!Config.hasServer(c) || !hasWidgets(c)) return;
        JobScheduler js = c.getSystemService(JobScheduler.class);
        if (js == null) return;
        js.schedule(new JobInfo.Builder(JOB_NOW, new ComponentName(c, WidgetJob.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .build());
    }

    static void refreshIfPresent(Context c) {
        if (!Config.hasServer(c) || !hasWidgets(c)) return;
        schedule(c);
        now(c);
    }

    static void render(Context c) {
        AppWidgetManager m = AppWidgetManager.getInstance(c);
        if (m == null) return;
        int[] ids = m.getAppWidgetIds(new ComponentName(c, NotesWidget.class));
        if (ids.length == 0) return;

        boolean configured = Config.hasServer(c);
        SharedPreferences prefs = c.getSharedPreferences(PREFS, 0);
        boolean authed = configured && prefs.getBoolean(KEY_AUTH, false);
        JSONArray notes = configured ? parseArray(prefs.getString(KEY_NOTES, "[]")) : new JSONArray();

        for (int appWidgetId : ids) {
            RemoteViews v = new RemoteViews(c.getPackageName(), R.layout.widget);
            if (!configured) {
                v.setOnClickPendingIntent(R.id.header, openConnect(c, 40, false, null));
                v.setOnClickPendingIntent(R.id.btn_search, openConnect(c, 41, false, "search"));
                v.setOnClickPendingIntent(R.id.btn_add, openConnect(c, 42, true, null));
                v.setViewVisibility(R.id.list, View.GONE);
                v.setViewVisibility(R.id.empty, View.VISIBLE);
                v.setTextViewText(R.id.empty, c.getString(R.string.widget_connect));
                v.setOnClickPendingIntent(R.id.empty, openConnect(c, 43, false, null));
            } else {
                v.setOnClickPendingIntent(R.id.header, openMain(c, 40, null));
                v.setOnClickPendingIntent(R.id.btn_search, openMain(c, 41, Config.ACTION_SEARCH));
                v.setOnClickPendingIntent(R.id.btn_add, openCapture(c, 42));

                if (!authed) {
                    v.setViewVisibility(R.id.list, View.GONE);
                    v.setViewVisibility(R.id.empty, View.VISIBLE);
                    v.setTextViewText(R.id.empty, c.getString(R.string.widget_sign_in));
                    v.setOnClickPendingIntent(R.id.empty, openMain(c, 43, null));
                } else if (notes.length() == 0) {
                    v.setViewVisibility(R.id.list, View.GONE);
                    v.setViewVisibility(R.id.empty, View.VISIBLE);
                    v.setTextViewText(R.id.empty, c.getString(R.string.widget_empty));
                    v.setOnClickPendingIntent(R.id.empty, openCapture(c, 44));
                } else {
                    v.setViewVisibility(R.id.empty, View.GONE);
                    v.setViewVisibility(R.id.list, View.VISIBLE);
                    RemoteViews.RemoteCollectionItems.Builder items = new RemoteViews.RemoteCollectionItems.Builder();
                    int count = Math.min(8, notes.length());
                    for (int i = 0; i < count; i++) {
                        JSONObject n = notes.optJSONObject(i);
                        if (n == null) continue;
                        String noteId = n.optString("id", "");
                        if (!Config.validId(noteId)) continue;
                        String title = n.optString("title", "").trim();
                        if (title.isEmpty()) title = c.getString(R.string.untitled);
                        String when = Config.relativeDate(c, n.optLong("updated", 0));
                        String folder = n.optString("folder", "").trim();
                        boolean pinned = n.optBoolean("pinned", false);

                        RemoteViews row = new RemoteViews(c.getPackageName(), R.layout.widget_row);
                        row.setTextViewText(R.id.row_title, title);
                        row.setTextViewText(R.id.row_date, when);
                        if (folder.isEmpty()) {
                            row.setViewVisibility(R.id.row_folder, View.GONE);
                        } else {
                            row.setViewVisibility(R.id.row_folder, View.VISIBLE);
                            row.setTextViewText(R.id.row_folder, " · " + folder);
                        }
                        row.setViewVisibility(R.id.pin, pinned ? View.VISIBLE : View.GONE);
                        row.setOnClickFillInIntent(R.id.row, new Intent()
                                .putExtra("action", "open")
                                .putExtra("id", noteId));
                        items.addItem(stableId(noteId, i), row);
                    }
                    items.setHasStableIds(true);
                    items.setViewTypeCount(1);
                    v.setRemoteAdapter(R.id.list, items.build());
                    // ListView template PendingIntent must be MUTABLE; explicit component satisfies Android 14+
                    Intent tmpl = new Intent(c, Main.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    PendingIntent templatePi = PendingIntent.getActivity(c, 45, tmpl,
                            PendingIntent.FLAG_MUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
                    v.setPendingIntentTemplate(R.id.list, templatePi);
                }
            }
            m.updateAppWidget(appWidgetId, v);
        }
    }

    private static PendingIntent openConnect(Context c, int code, boolean openCapture, String mainAction) {
        Intent i = new Intent(c, Connect.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (openCapture) i.putExtra(Connect.EXTRA_OPEN_CAPTURE, true);
        if (mainAction != null) i.putExtra(Connect.EXTRA_MAIN_ACTION, mainAction);
        return PendingIntent.getActivity(c, code, i,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static PendingIntent openMain(Context c, int code, String action) {
        Intent i = new Intent(c, Main.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (action != null) i.setAction(action);
        return PendingIntent.getActivity(c, code, i,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static PendingIntent openCapture(Context c, int code) {
        Intent i = new Intent(c, Capture.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        return PendingIntent.getActivity(c, code, i,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static JSONArray parseArray(String raw) {
        try { return new JSONArray(raw); }
        catch (Exception e) { return new JSONArray(); }
    }

    private static long stableId(String id, int idx) {
        return (((long) id.hashCode()) << 16) ^ (idx & 0xffffL);
    }
}
