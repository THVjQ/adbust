import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;
import android.os.Looper;
import android.util.Base64;

import java.io.ByteArrayOutputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.security.MessageDigest;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * Runs on the phone through app_process (not installed as an app):
 *   CLASSPATH=/data/local/tmp/adbust-applist.dex app_process / AppList
 * Prints one tab-separated line per installed app:
 *   pkg  label  system(0/1)  enabled(0/1)  launcher(0/1)  installer  firstInstallMs
 * Plain adb has no way to read app names, which is why this exists.
 *
 * --icons pkg...  base64 PNG launcher icons
 * --threat [offset count]  one JSON line per package for the threat scanner,
 *                 sorted by package, then {"total","from","to"}
 *                 (signing cert hashes, granted permissions, privileged hooks)
 */
public class AppList {
    static Context systemContext() throws Exception {
        Looper.prepareMainLooper();
        Class<?> at = Class.forName("android.app.ActivityThread");
        Constructor<?> ctor = at.getDeclaredConstructor();
        ctor.setAccessible(true);
        Object thread = ctor.newInstance();
        Field cur = at.getDeclaredField("sCurrentActivityThread");
        cur.setAccessible(true);
        cur.set(null, thread);
        // Samsung's CompatSandbox reads the configuration while building the
        // system context, so give the thread a ConfigurationController first.
        try {
            Class<?> cc = Class.forName("android.app.ConfigurationController");
            Class<?> internal = Class.forName("android.app.ActivityThreadInternal");
            Constructor<?> ccCtor = cc.getDeclaredConstructor(internal);
            ccCtor.setAccessible(true);
            Field ccField = at.getDeclaredField("mConfigurationController");
            ccField.setAccessible(true);
            ccField.set(thread, ccCtor.newInstance(thread));
        } catch (Throwable t) { /* before Android 12 there is none */ }
        Method get = at.getDeclaredMethod("getSystemContext");
        return (Context) get.invoke(thread);
    }

    static String clean(CharSequence s) {
        return s == null ? "" : s.toString().replace('\t', ' ').replace('\n', ' ').trim();
    }

    // Render each requested package's launcher icon to a small PNG and print
    //   pkg  base64png
    // one per line. Called as: app_process / AppList --icons pkg1 pkg2 ...
    static void printIcons(PackageManager pm, String[] args) {
        final int size = 48;
        StringBuilder out = new StringBuilder();
        for (int i = 1; i < args.length; i++) {
            String pkg = args[i];
            try {
                Drawable d = pm.getApplicationInfo(pkg, 0).loadIcon(pm);
                Bitmap bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
                Canvas c = new Canvas(bmp);
                d.setBounds(0, 0, size, size);
                d.draw(c);
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                bmp.compress(Bitmap.CompressFormat.PNG, 100, bos);
                bmp.recycle();
                out.append(pkg).append('\t')
                   .append(Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP))
                   .append('\n');
            } catch (Throwable t) { /* skip apps we can't render */ }
        }
        System.out.print(out);
        System.out.flush();
    }

    public static void main(String[] args) throws Exception {
        PackageManager pm = systemContext().getPackageManager();
        if (args.length > 0 && "--icons".equals(args[0])) {
            printIcons(pm, args);
            return;
        }
        if (args.length > 0 && "--threat".equals(args[0])) {
            int off = args.length > 1 ? Integer.parseInt(args[1]) : 0;
            int lim = args.length > 2 ? Integer.parseInt(args[2]) : Integer.MAX_VALUE;
            printThreat(pm, off, lim);
            return;
        }
        Set<String> launchers = new HashSet<>();
        Intent main = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        for (ResolveInfo ri : pm.queryIntentActivities(main, 0)) {
            launchers.add(ri.activityInfo.packageName);
        }
        List<PackageInfo> pkgs = pm.getInstalledPackages(0);
        StringBuilder out = new StringBuilder();
        for (PackageInfo pi : pkgs) {
            ApplicationInfo ai = pi.applicationInfo;
            if (ai == null) continue;
            String label;
            try {
                label = clean(ai.loadLabel(pm));
            } catch (Throwable t) {
                label = "";
            }
            String installer = "";
            try {
                installer = clean(pm.getInstallSourceInfo(pi.packageName).getInstallingPackageName());
            } catch (Throwable t) { /* not every package has one */ }
            boolean system = (ai.flags & ApplicationInfo.FLAG_SYSTEM) != 0;
            out.append(pi.packageName).append('\t').append(label).append('\t')
               .append(system ? 1 : 0).append('\t').append(ai.enabled ? 1 : 0).append('\t')
               .append(launchers.contains(pi.packageName) ? 1 : 0).append('\t')
               .append(installer).append('\t').append(pi.firstInstallTime).append('\n');
        }
        System.out.print(out);
        System.out.flush();
    }
    // ------------------------------------------------------------ threat scan
    // `app_process / AppList --threat` prints one JSON object per line per
    // package, for the threat scanner: signing certificate hashes (to match
    // the stalkerware/spyware indicator lists), granted permissions, and the
    // privileged services it declares. Read-only; nothing on the phone changes.

    static String js(String s) {
        if (s == null) return "\"\"";
        StringBuilder b = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"' || c == '\\') b.append('\\').append(c);
            else if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
            else b.append(c);
        }
        return b.append('"').toString();
    }

    static String hex(byte[] d) {
        StringBuilder b = new StringBuilder();
        for (byte x : d) b.append(String.format("%02X", x & 0xff));
        return b.toString();
    }

    static String jsList(List<String> l) {
        StringBuilder b = new StringBuilder("[");
        for (int i = 0; i < l.size(); i++) b.append(i > 0 ? "," : "").append(js(l.get(i)));
        return b.append(']').toString();
    }

    static String shortPerm(String p) {
        return p.startsWith("android.permission.") ? p.substring(19) : p;
    }

    @SuppressWarnings("deprecation")
    static android.content.pm.Signature[] signers(PackageManager pm, String pkg) {
        try {
            if (android.os.Build.VERSION.SDK_INT >= 28) {
                PackageInfo pi = pm.getPackageInfo(pkg, PackageManager.GET_SIGNING_CERTIFICATES);
                android.content.pm.SigningInfo si = pi.signingInfo;
                if (si == null) return new android.content.pm.Signature[0];
                return si.hasMultipleSigners() ? si.getApkContentsSigners()
                                               : si.getSigningCertificateHistory();
            }
            return pm.getPackageInfo(pkg, PackageManager.GET_SIGNATURES).signatures;
        } catch (Throwable t) {
            return new android.content.pm.Signature[0];
        }
    }

    @SuppressWarnings("deprecation")
    static void printThreat(PackageManager pm, int offset, int limit) throws Exception {
        Set<String> launchers = new HashSet<>();
        Intent main = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        for (ResolveInfo ri : pm.queryIntentActivities(main, 0)) {
            launchers.add(ri.activityInfo.packageName);
        }
        MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
        MessageDigest sha256 = MessageDigest.getInstance("SHA-256");
        int flags = PackageManager.GET_PERMISSIONS | PackageManager.GET_SERVICES
                  | PackageManager.GET_RECEIVERS | PackageManager.GET_DISABLED_COMPONENTS;
        List<PackageInfo> pkgs;
        try {
            pkgs = pm.getInstalledPackages(flags);
        } catch (Throwable t) {
            // Binder transaction too large on phones with hundreds of apps:
            // list bare, then read each one on its own.
            pkgs = new java.util.ArrayList<>();
            for (PackageInfo bare : pm.getInstalledPackages(0)) {
                try { pkgs.add(pm.getPackageInfo(bare.packageName, flags)); }
                catch (Throwable t2) { pkgs.add(bare); }
            }
        }
        // Stable order so the page can read the list in pages
        // (--threat <offset> <count>): one huge shell reply can get cut short.
        pkgs = new java.util.ArrayList<>(pkgs);
        java.util.Collections.sort(pkgs, (a, b) -> a.packageName.compareTo(b.packageName));
        int total = pkgs.size();
        int from = Math.min(Math.max(offset, 0), total);
        int to = (int) Math.min((long) from + Math.max(limit, 0), total);
        pkgs = pkgs.subList(from, to);
        StringBuilder out = new StringBuilder();
        for (PackageInfo pi : pkgs) {
            ApplicationInfo ai = pi.applicationInfo;
            if (ai == null) continue;
            boolean system = (ai.flags & ApplicationInfo.FLAG_SYSTEM) != 0;
            String label = "";
            try { label = clean(ai.loadLabel(pm)); } catch (Throwable t) { }
            String installer = "";
            try {
                installer = clean(pm.getInstallSourceInfo(pi.packageName).getInstallingPackageName());
            } catch (Throwable t) { }
            List<String> c1 = new java.util.ArrayList<>(), c256 = new java.util.ArrayList<>();
            for (android.content.pm.Signature sg : signers(pm, pi.packageName)) {
                byte[] der = sg.toByteArray();
                c1.add(hex(sha1.digest(der)));
                c256.add(hex(sha256.digest(der)));
            }
            List<String> granted = new java.util.ArrayList<>();
            if (pi.requestedPermissions != null) {
                for (int i = 0; i < pi.requestedPermissions.length; i++) {
                    boolean g = pi.requestedPermissionsFlags != null
                        && i < pi.requestedPermissionsFlags.length
                        && (pi.requestedPermissionsFlags[i] & PackageInfo.REQUESTED_PERMISSION_GRANTED) != 0;
                    String p = shortPerm(pi.requestedPermissions[i]);
                    // Special-access permissions are granted through app-ops or
                    // settings, not this flag, so list them as requested.
                    if (g) granted.add(p);
                    else if (p.equals("SYSTEM_ALERT_WINDOW") || p.equals("REQUEST_INSTALL_PACKAGES")
                             || p.equals("PACKAGE_USAGE_STATS") || p.equals("MANAGE_EXTERNAL_STORAGE"))
                        granted.add("?" + p);
                }
            }
            // Privileged services/receivers it declares: the hooks stalkerware
            // uses (accessibility, notification listener, device admin, VPN).
            List<String> hooks = new java.util.ArrayList<>();
            if (pi.services != null) for (android.content.pm.ServiceInfo s : pi.services) {
                if (s.permission == null) continue;
                String p = shortPerm(s.permission);
                if (p.equals("BIND_ACCESSIBILITY_SERVICE") || p.equals("BIND_NOTIFICATION_LISTENER_SERVICE")
                    || p.equals("BIND_VPN_SERVICE") || p.equals("BIND_DEVICE_ADMIN"))
                    hooks.add(p + ":" + s.name);
            }
            if (pi.receivers != null) for (android.content.pm.ActivityInfo r : pi.receivers) {
                if (r.permission != null && shortPerm(r.permission).equals("BIND_DEVICE_ADMIN"))
                    hooks.add("BIND_DEVICE_ADMIN:" + r.name);
            }
            out.append("{\"pkg\":").append(js(pi.packageName))
               .append(",\"label\":").append(js(label))
               .append(",\"system\":").append(system ? 1 : 0)
               .append(",\"updatedSystem\":").append((ai.flags & ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) != 0 ? 1 : 0)
               .append(",\"enabled\":").append(ai.enabled ? 1 : 0)
               .append(",\"launcher\":").append(launchers.contains(pi.packageName) ? 1 : 0)
               .append(",\"installer\":").append(js(installer))
               .append(",\"installed\":").append(pi.firstInstallTime)
               .append(",\"updated\":").append(pi.lastUpdateTime)
               .append(",\"version\":").append(js(pi.versionName))
               .append(",\"uid\":").append(ai.uid)
               .append(",\"apk\":").append(js(ai.sourceDir))
               .append(",\"cert1\":").append(jsList(c1))
               .append(",\"cert256\":").append(jsList(c256))
               .append(",\"perms\":").append(jsList(system ? new java.util.ArrayList<String>() : granted))
               .append(",\"hooks\":").append(jsList(hooks))
               .append("}\n");
        }
        out.append("{\"total\":").append(total).append(",\"from\":").append(from)
           .append(",\"to\":").append(to).append("}\n");
        System.out.print(out);
        System.out.flush();
    }
}
