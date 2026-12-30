package io.github.percique.hostnotes;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.security.SecureRandom;
import java.util.List;
import java.util.regex.Pattern;

/** Minimal provider solely for temporary camera captures so no CAMERA permission is required. */
public class CameraProvider extends ContentProvider {
    static final String AUTHORITY = "io.github.percique.hostnotes.files";
    private static final Pattern SAFE_NAME = Pattern.compile("^[A-Za-z0-9._-]{1,80}$");
    private static final SecureRandom RNG = new SecureRandom();

    static Uri createPhoto(Context c, File[] outFile) throws IOException {
        File dir = new File(c.getCacheDir(), "cam");
        if (!dir.exists() && !dir.mkdirs()) throw new IOException("cam dir");
        long cutoff = System.currentTimeMillis() - 24L * 3600L * 1000L;
        File[] old = dir.listFiles();
        if (old != null) {
            for (File f : old) {
                if (f.lastModified() < cutoff) f.delete();
            }
        }
        String name = "photo_" + System.currentTimeMillis() + "_" + Integer.toHexString(RNG.nextInt(0x10000)) + ".jpg";
        File f = new File(dir, name);
        if (!f.createNewFile()) throw new IOException("cam file");
        outFile[0] = f;
        return new Uri.Builder().scheme("content").authority(AUTHORITY).appendPath("cam").appendPath(name).build();
    }

    private File resolve(Uri uri) throws FileNotFoundException {
        Context c = getContext();
        if (c == null || uri == null || !AUTHORITY.equals(uri.getAuthority())) {
            throw new FileNotFoundException("bad uri");
        }
        List<String> seg = uri.getPathSegments();
        if (seg.size() != 2 || !"cam".equals(seg.get(0))) throw new FileNotFoundException("bad path");
        String name = seg.get(1);
        if (!SAFE_NAME.matcher(name).matches() || name.contains("..")) throw new FileNotFoundException("bad name");
        try {
            File base = new File(c.getCacheDir(), "cam").getCanonicalFile();
            File f = new File(base, name).getCanonicalFile();
            if (!f.getPath().startsWith(base.getPath() + File.separator)) throw new FileNotFoundException("escape");
            return f;
        } catch (IOException e) {
            throw new FileNotFoundException("io");
        }
    }

    @Override public boolean onCreate() { return true; }

    @Override public Cursor query(Uri uri, String[] proj, String sel, String[] args, String sort) {
        File f;
        try { f = resolve(uri); } catch (FileNotFoundException e) { return null; }
        String[] cols = proj != null && proj.length > 0 ? proj
                : new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
        MatrixCursor cur = new MatrixCursor(cols, 1);
        Object[] row = new Object[cols.length];
        for (int i = 0; i < cols.length; i++) {
            if (OpenableColumns.DISPLAY_NAME.equals(cols[i])) row[i] = f.getName();
            else if (OpenableColumns.SIZE.equals(cols[i])) row[i] = f.length();
            else row[i] = null;
        }
        cur.addRow(row);
        return cur;
    }

    @Override public String getType(Uri uri) { return "image/jpeg"; }

    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File f = resolve(uri);
        return ParcelFileDescriptor.open(f, ParcelFileDescriptor.parseMode(mode));
    }

    @Override public int delete(Uri uri, String sel, String[] args) {
        try { return resolve(uri).delete() ? 1 : 0; } catch (FileNotFoundException e) { return 0; }
    }

    @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri uri, ContentValues values, String sel, String[] args) { throw new UnsupportedOperationException(); }
}
