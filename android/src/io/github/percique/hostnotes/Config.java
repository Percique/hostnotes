package io.github.percique.hostnotes;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.webkit.CookieManager;
import android.webkit.WebStorage;
import android.webkit.WebView;
import java.io.*;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.Locale;
import java.util.regex.Pattern;
import org.json.JSONObject;

final class Config {
    static final int VERSION = 1;
    static final String UA_TOKEN = "Hostnotes/" + VERSION;
    static final String UA_SUFFIX = " Hostnotes/" + VERSION + " NotesApp/" + VERSION;
    static final String ACTION_NEW = "io.github.percique.hostnotes.NEW";
    static final String ACTION_SEARCH = "io.github.percique.hostnotes.SEARCH";
    static final String ACTION_CAPTURE = "io.github.percique.hostnotes.CAPTURE";

    static final int MAX_TEXT = 200_000;
    static final int MAX_FOLDER_DEPTH = 8;
    private static final int MAX_FOLDER_SEG_CP = 80;
    static final int MAX_IMAGES = 10;
    static final long MAX_IMAGE_BYTES = 50L * 1024L * 1024L;
    static final int HTTP_TIMEOUT = 10_000;
    static final int PROBE_TIMEOUT = 6_000;

    private static final String SERVER_PREFS = "server";
    private static final String KEY_ORIGIN = "origin";

    static final Pattern NOTE_ID = Pattern.compile("^[\\w-]{8,64}$");
    private static final Pattern SINGLE_LABEL = Pattern.compile("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$");
    private static final Pattern ALL_DIGITS = Pattern.compile("^[0-9]+$");
    private static final Pattern HEX_INT = Pattern.compile("^0x[0-9a-f]+$");
    private static final Pattern BAD_CHARS = Pattern.compile("[\\\\/:*?\"<>|\\u0000-\\u001f]");
    private static final Pattern JS_WS = Pattern.compile("[ \\t\\n\\r\\f\\u000B\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]+");
    private static final Pattern EDGE_DOT_WS = Pattern.compile("^[.\\s\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]+|[.\\s\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]+$");

    private static final DateTimeFormatter FMT_TIME = DateTimeFormatter.ofPattern("HH:mm", Locale.ENGLISH);
    private static final DateTimeFormatter FMT_DAY = DateTimeFormatter.ofPattern("MMM d", Locale.ENGLISH);
    private static final DateTimeFormatter FMT_FULL = DateTimeFormatter.ofPattern("MMM d, yyyy", Locale.ENGLISH);

    static final class ParsedOrigin {
        final String origin;
        final boolean isHttp;
        final String errorKind; // null when valid, else "invalid" or "https_required"

        ParsedOrigin(String origin, boolean isHttp, String errorKind) {
            this.origin = origin;
            this.isHttp = isHttp;
            this.errorKind = errorKind;
        }
    }

    static boolean validId(String id) {
        return id != null && NOTE_ID.matcher(id).matches();
    }

    static boolean isDebug(Context c) {
        return (c.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    static String prefillSite(Context c) {
        try {
            return c.getString(R.string.prefill_site).trim();
        } catch (Exception ignored) {
            return "";
        }
    }

    static String site(Context c) {
        String s = c.getSharedPreferences(SERVER_PREFS, 0).getString(KEY_ORIGIN, null);
        if (s == null || s.isEmpty()) return null;
        ParsedOrigin p = parseServerInput(s);
        return p.errorKind == null ? p.origin : null;
    }

    static boolean hasServer(Context c) {
        return site(c) != null;
    }

    static String siteUrl(Context c) {
        String s = site(c);
        return s == null ? null : s + "/";
    }

    static void setSite(Context c, String origin) {
        ParsedOrigin p = parseServerInput(origin);
        if (p.errorKind != null) throw new IllegalArgumentException("Invalid origin");
        c.getSharedPreferences(SERVER_PREFS, 0).edit().putString(KEY_ORIGIN, p.origin).commit();
    }

    static void clearSite(Context c) {
        c.getSharedPreferences(SERVER_PREFS, 0).edit().remove(KEY_ORIGIN).commit();
    }

    /** Clears cookies, WebView storage, widget and folder caches for the current server. Queue items stay intact. */
    static void clearServerState(Context c, WebView webOrNull) {
        Context app = c.getApplicationContext();
        NotesWidget.cancelJobs(app);
        clearSite(app);
        try {
            CookieManager cm = CookieManager.getInstance();
            cm.removeAllCookies(null);
            cm.flush();
        } catch (Throwable ignored) {
        }
        try {
            WebStorage.getInstance().deleteAllData();
        } catch (Throwable ignored) {
        }
        if (webOrNull != null) {
            try {
                webOrNull.stopLoading();
                webOrNull.loadUrl("about:blank");
                webOrNull.clearCache(true);
                webOrNull.clearHistory();
                webOrNull.clearFormData();
            } catch (Throwable ignored) {
            }
        }
        Folders.clear(app);
        Capture.clearLastFolder(app);
        NotesWidget.clearCache(app);
        Queue.refreshNotifications(app);
    }

    /** Parses and normalizes user input to a canonical origin (scheme://host[:port]), enforcing HTTPS on public hosts. */
    static ParsedOrigin parseServerInput(String raw) {
        if (raw == null) return new ParsedOrigin(null, false, "invalid");
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) return new ParsedOrigin(null, false, "invalid");
        String withScheme = trimmed.contains("://") ? trimmed : "https://" + trimmed;
        URI uri;
        try {
            uri = new URI(withScheme);
        } catch (Exception e) {
            return new ParsedOrigin(null, false, "invalid");
        }
        String scheme = uri.getScheme();
        if (scheme == null) return new ParsedOrigin(null, false, "invalid");
        scheme = scheme.toLowerCase(Locale.ROOT);
        if (!"https".equals(scheme) && !"http".equals(scheme)) {
            return new ParsedOrigin(null, false, "invalid");
        }
        if (uri.getRawUserInfo() != null) return new ParsedOrigin(null, false, "invalid");
        String host = uri.getHost();
        if (host == null || host.isEmpty()) return new ParsedOrigin(null, false, "invalid");
        int port = uri.getPort();
        // Reject explicit invalid ports like :0 or :99999 where URI may still parse authority
        if (port == 0 || port > 65535) return new ParsedOrigin(null, false, "invalid");
        if (port < -1) return new ParsedOrigin(null, false, "invalid");

        String normHost = normalizeHost(host);
        if (normHost == null) return new ParsedOrigin(null, false, "invalid");

        boolean isHttp = "http".equals(scheme);
        if (isHttp && !isCleartextAllowed(normHost)) {
            return new ParsedOrigin(null, true, "https_required");
        }

        boolean defaultPort = port == -1 || (isHttp && port == 80) || (!isHttp && port == 443);
        String origin = scheme + "://" + normHost + (defaultPort ? "" : ":" + port);
        return new ParsedOrigin(origin, isHttp, null);
    }

    private static String normalizeHost(String host) {
        String h = host.toLowerCase(Locale.ROOT);
        if (h.startsWith("[") && h.endsWith("]")) {
            return parseIpv6(h.substring(1, h.length() - 1)) != null ? h : null;
        }
        while (h.endsWith(".")) h = h.substring(0, h.length() - 1);
        if (h.isEmpty() || h.length() > 253) return null;
        for (int i = 0; i < h.length(); i++) {
            char ch = h.charAt(i);
            boolean ok = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '-' || ch == '.';
            if (!ok) return null;
        }
        if (h.startsWith(".") || h.contains("..")) return null;
        return h;
    }

    /**
     * Plain HTTP is permitted only for localhost, loopback, private/link-local/CGNAT (100.64/10) IPs,
     * single-label LAN names, .local, .lan, .home.arpa, and .ts.net.
     */
    static boolean isCleartextAllowed(String rawHost) {
        if (rawHost == null || rawHost.isEmpty()) return false;
        String h = rawHost.trim().toLowerCase(Locale.ROOT);
        if (h.startsWith("[") && h.endsWith("]")) {
            h = h.substring(1, h.length() - 1);
        }
        int zone = h.indexOf('%');
        if (zone >= 0) h = h.substring(0, zone);
        while (h.endsWith(".")) h = h.substring(0, h.length() - 1);
        if (h.isEmpty()) return false;

        if ("localhost".equals(h)) return true;

        byte[] v4 = parseIpv4(h);
        if (v4 != null) return isLocalIpv4(v4);

        if (h.indexOf(':') >= 0) {
            byte[] v6 = parseIpv6(h);
            return v6 != null && isLocalIpv6(v6);
        }

        if (hasSuffix(h, ".local") || hasSuffix(h, ".lan")
                || hasSuffix(h, ".home.arpa") || hasSuffix(h, ".ts.net")) {
            return true;
        }

        if (h.indexOf('.') < 0) {
            // Disallow integer/hex IP encodings (e.g. 134744072 or 0x08080808) that some resolvers treat as public IPv4
            if (ALL_DIGITS.matcher(h).matches() || HEX_INT.matcher(h).matches()) return false;
            return SINGLE_LABEL.matcher(h).matches();
        }
        return false;
    }

    private static boolean hasSuffix(String host, String suffix) {
        return host.length() > suffix.length() && host.endsWith(suffix);
    }

    private static boolean isLocalIpv4(byte[] b) {
        int a = b[0] & 0xff;
        int c = b[1] & 0xff;
        return a == 127                             // 127.0.0.0/8 loopback
                || a == 10                          // 10.0.0.0/8 RFC 1918
                || (a == 172 && c >= 16 && c <= 31) // 172.16.0.0/12 RFC 1918
                || (a == 192 && c == 168)           // 192.168.0.0/16 RFC 1918
                || (a == 169 && c == 254)           // 169.254.0.0/16 link-local
                || (a == 100 && c >= 64 && c <= 127); // 100.64.0.0/10 CGNAT / Tailscale
    }

    private static boolean isLocalIpv6(byte[] b) {
        boolean loopback = true;
        for (int i = 0; i < 15; i++) {
            if (b[i] != 0) { loopback = false; break; }
        }
        if (loopback && b[15] == 1) return true; // ::1
        int b0 = b[0] & 0xff, b1 = b[1] & 0xff;
        if ((b0 & 0xfe) == 0xfc) return true;    // fc00::/7 ULA
        if (b0 == 0xfe && (b1 & 0xc0) == 0x80) return true; // fe80::/10 link-local
        // IPv4-mapped ::ffff:a.b.c.d
        boolean mapped = true;
        for (int i = 0; i < 10; i++) {
            if (b[i] != 0) { mapped = false; break; }
        }
        if (mapped && (b[10] & 0xff) == 0xff && (b[11] & 0xff) == 0xff) {
            return isLocalIpv4(new byte[]{b[12], b[13], b[14], b[15]});
        }
        return false;
    }

    private static byte[] parseIpv4(String s) {
        String[] parts = s.split("\\.", -1);
        if (parts.length != 4) return null;
        byte[] out = new byte[4];
        for (int i = 0; i < 4; i++) {
            String p = parts[i];
            if (p.isEmpty() || p.length() > 3) return null;
            if (p.length() > 1 && p.charAt(0) == '0') return null; // reject octal ambiguity
            int val = 0;
            for (int j = 0; j < p.length(); j++) {
                char ch = p.charAt(j);
                if (ch < '0' || ch > '9') return null;
                val = val * 10 + (ch - '0');
            }
            if (val > 255) return null;
            out[i] = (byte) val;
        }
        return out;
    }

    private static byte[] parseIpv6(String s) {
        if (s == null || s.isEmpty()) return null;
        // Handle embedded IPv4 suffix (e.g. ::ffff:192.168.1.1)
        int lastColon = s.lastIndexOf(':');
        if (s.indexOf('.') >= 0) {
            if (lastColon < 0) return null;
            byte[] v4 = parseIpv4(s.substring(lastColon + 1));
            if (v4 == null) return null;
            int hi = ((v4[0] & 0xff) << 8) | (v4[1] & 0xff);
            int lo = ((v4[2] & 0xff) << 8) | (v4[3] & 0xff);
            s = s.substring(0, lastColon + 1)
                    + Integer.toHexString(hi) + ":" + Integer.toHexString(lo);
        }
        String[] sides = s.split("::", -1);
        if (sides.length > 2) return null;
        String[] left = sides[0].isEmpty() ? new String[0] : sides[0].split(":", -1);
        String[] right = sides.length == 2 && !sides[1].isEmpty() ? sides[1].split(":", -1) : new String[0];
        if (sides.length == 1 && left.length != 8) return null;
        if (sides.length == 2 && left.length + right.length >= 8) return null;

        byte[] out = new byte[16];
        int idx = 0;
        for (String seg : left) {
            int val = parseHex16(seg);
            if (val < 0) return null;
            out[idx++] = (byte) (val >> 8);
            out[idx++] = (byte) (val & 0xff);
        }
        int skip = (8 - left.length - right.length) * 2;
        idx += skip;
        for (String seg : right) {
            int val = parseHex16(seg);
            if (val < 0) return null;
            out[idx++] = (byte) (val >> 8);
            out[idx++] = (byte) (val & 0xff);
        }
        return out;
    }

    private static int parseHex16(String seg) {
        if (seg.isEmpty() || seg.length() > 4) return -1;
        int val = 0;
        for (int i = 0; i < seg.length(); i++) {
            int d = Character.digit(seg.charAt(i), 16);
            if (d < 0) return -1;
            val = (val << 4) | d;
        }
        return val;
    }

    static boolean isOriginAllowed(Uri u) {
        if (u == null || u.getScheme() == null || u.getHost() == null) return false;
        String scheme = u.getScheme().toLowerCase(Locale.ROOT);
        if ("https".equals(scheme)) return true;
        return "http".equals(scheme) && isCleartextAllowed(u.getHost());
    }

    private static int port(Uri u) {
        int p = u.getPort();
        if (p != -1) return p;
        return "https".equalsIgnoreCase(u.getScheme()) ? 443
                : "http".equalsIgnoreCase(u.getScheme()) ? 80 : -1;
    }

    static boolean ours(Context c, Uri u) {
        String configured = site(c);
        if (configured == null || u == null || u.getScheme() == null || u.getHost() == null) return false;
        if (!isOriginAllowed(u)) return false;
        Uri s = Uri.parse(configured);
        return s.getScheme() != null && s.getScheme().equalsIgnoreCase(u.getScheme())
                && s.getHost() != null && s.getHost().equalsIgnoreCase(u.getHost())
                && port(u) == port(s);
    }

    /** Central HTTP factory enforcing per-host cleartext rules, timeouts, and disabled redirects. */
    static HttpURLConnection openConnection(String urlStr, int timeoutMs) throws IOException {
        Uri u = Uri.parse(urlStr);
        if (!isOriginAllowed(u)) {
            throw new SecurityException("Cleartext HTTP is not allowed for " + u.getHost());
        }
        HttpURLConnection h = (HttpURLConnection) new URL(urlStr).openConnection();
        h.setConnectTimeout(timeoutMs);
        h.setReadTimeout(timeoutMs);
        h.setInstanceFollowRedirects(false);
        h.setRequestProperty("User-Agent", UA_TOKEN);
        return h;
    }

    static String rawCookie(Context c) {
        String u = siteUrl(c);
        if (u == null) return null;
        try {
            String v = CookieManager.getInstance().getCookie(u);
            return v == null || v.isEmpty() ? null : v;
        } catch (Throwable ignored) {
            return null;
        }
    }

    static String sessionCookie(Context c) {
        String v = rawCookie(c);
        return v != null && v.contains("shn_session=") ? v : null;
    }

    static boolean hasNetwork(Context c) {
        ConnectivityManager cm = c.getSystemService(ConnectivityManager.class);
        if (cm == null) return false;
        Network n = cm.getActiveNetwork();
        if (n == null) return false;
        NetworkCapabilities cap = cm.getNetworkCapabilities(n);
        return cap != null && cap.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
    }

    static String relativeDate(Context c, long ts) {
        if (ts <= 0) return "";
        long now = System.currentTimeMillis();
        if (now >= ts && now - ts < 60_000L) return c.getString(R.string.date_just_now);
        ZoneId z = ZoneId.systemDefault();
        ZonedDateTime d = Instant.ofEpochMilli(ts).atZone(z);
        ZonedDateTime n = Instant.ofEpochMilli(now).atZone(z);
        if (d.toLocalDate().equals(n.toLocalDate())) return FMT_TIME.format(d);
        if (d.toLocalDate().equals(n.toLocalDate().minusDays(1))) return c.getString(R.string.date_yesterday);
        return (d.getYear() == n.getYear() ? FMT_DAY : FMT_FULL).format(d);
    }

    /** Matches server normalizeFolder/safeName rules so invalid input never blocks the queue. */
    static String sanitizeFolder(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        String s = Normalizer.normalize(raw, Normalizer.Form.NFC).replace('\\', '/');
        String[] parts = s.split("/");
        StringBuilder out = new StringBuilder();
        int depth = 0;
        for (String part : parts) {
            if (depth >= MAX_FOLDER_DEPTH) break;
            String seg = sanitizeSegment(part);
            if (seg.isEmpty()) continue;
            if (out.length() > 0) out.append('/');
            out.append(seg);
            depth++;
        }
        return out.toString();
    }

    private static String sanitizeSegment(String raw) {
        String s = BAD_CHARS.matcher(raw).replaceAll(" ");
        s = JS_WS.matcher(s).replaceAll(" ");
        s = EDGE_DOT_WS.matcher(s).replaceAll("");
        if (s.isEmpty()) return "";
        if (s.codePointCount(0, s.length()) > MAX_FOLDER_SEG_CP) {
            s = s.substring(0, s.offsetByCodePoints(0, MAX_FOLDER_SEG_CP));
            s = EDGE_DOT_WS.matcher(s).replaceAll("");
        }
        if (s.isEmpty() || ".".equals(s) || "..".equals(s)) return "";
        return Normalizer.normalize(s, Normalizer.Form.NFC);
    }

    static String readStream(InputStream in, int limit) throws IOException {
        if (in == null) return "";
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) > 0) {
            int take = Math.min(n, limit - out.size());
            if (take > 0) out.write(buf, 0, take);
            if (out.size() >= limit) break;
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    static String errorMessage(HttpURLConnection h, int code) {
        try (InputStream err = h.getErrorStream()) {
            String body = readStream(err, 8192);
            if (!body.isEmpty()) {
                String msg = new JSONObject(body).optString("error", "").trim();
                if (!msg.isEmpty()) return msg;
            }
        } catch (Exception ignored) {
        }
        return "HTTP " + code;
    }

    static void writeAtomic(File target, String content) throws IOException {
        File dir = target.getParentFile();
        if (dir != null && !dir.exists() && !dir.mkdirs()) throw new IOException("mkdir failed");
        File tmp = new File(dir, target.getName() + ".tmp");
        try (FileOutputStream fos = new FileOutputStream(tmp)) {
            fos.write(content.getBytes(StandardCharsets.UTF_8));
            fos.getFD().sync();
        }
        if (!tmp.renameTo(target)) {
            if (target.exists() && !target.delete()) {
                tmp.delete();
                throw new IOException("replace failed");
            }
            if (!tmp.renameTo(target)) {
                tmp.delete();
                throw new IOException("rename failed");
            }
        }
    }

    static String readText(File f) throws IOException {
        try (FileInputStream in = new FileInputStream(f)) {
            return readStream(in, 2 * 1024 * 1024);
        }
    }

    static void deleteTree(File f) {
        if (f == null || !f.exists()) return;
        File[] list = f.listFiles();
        if (list != null) {
            for (File c : list) deleteTree(c);
        }
        f.delete();
    }
}
