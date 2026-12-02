import android.content.ContentProviderOperation;
import android.content.ContentProviderResult;
import android.content.ContentResolver;
import android.content.Context;
import android.provider.ContactsContract;
import android.provider.ContactsContract.CommonDataKinds;
import android.provider.ContactsContract.Data;
import android.provider.ContactsContract.RawContacts;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.FileInputStream;
import java.io.InputStreamReader;
import java.util.ArrayList;

/**
 * Data-transfer jobs that plain adb shell commands can't do. Runs like
 * AppList, through app_process as the shell user:
 *   CLASSPATH=/data/local/tmp/adbust-applist.dex app_process / DataTool --add-contacts FILE
 *
 * --add-contacts FILE   FILE holds one contact per line, as JSON in the page's
 *                       canonical shape (see web/client/src/data/formats.js).
 *                       Each becomes a phone-only ("Phone" / no account)
 *                       contact. Prints "ok N" per contact added,
 *                       "fail N message" per failure, then "done added failed".
 *
 * The shell user holds READ/WRITE_CONTACTS. The provider checks the calling
 * package against our uid, so the resolver comes from a com.android.shell
 * package context (uid 2000), not the "android" system context.
 */
public class DataTool {
    static ContentResolver resolver() throws Exception {
        Context sys = AppList.systemContext();
        try {
            return sys.createPackageContext("com.android.shell",
                    Context.CONTEXT_IGNORE_SECURITY).getContentResolver();
        } catch (Throwable t) {
            return sys.getContentResolver();
        }
    }

    static int phoneType(String t) {
        switch (t) {
            case "mobile": return CommonDataKinds.Phone.TYPE_MOBILE;
            case "home": return CommonDataKinds.Phone.TYPE_HOME;
            case "work": return CommonDataKinds.Phone.TYPE_WORK;
            case "main": return CommonDataKinds.Phone.TYPE_MAIN;
            case "homefax": return CommonDataKinds.Phone.TYPE_FAX_HOME;
            case "workfax": return CommonDataKinds.Phone.TYPE_FAX_WORK;
            case "pager": return CommonDataKinds.Phone.TYPE_PAGER;
            default: return CommonDataKinds.Phone.TYPE_OTHER;
        }
    }

    static int emailType(String t) {
        switch (t) {
            case "home": return CommonDataKinds.Email.TYPE_HOME;
            case "work": return CommonDataKinds.Email.TYPE_WORK;
            case "mobile": return CommonDataKinds.Email.TYPE_MOBILE;
            default: return CommonDataKinds.Email.TYPE_OTHER;
        }
    }

    static ContentProviderOperation.Builder data(String mime) {
        return ContentProviderOperation.newInsert(Data.CONTENT_URI)
                .withValueBackReference(Data.RAW_CONTACT_ID, 0)
                .withValue(Data.MIMETYPE, mime);
    }

    static String s(JSONObject o, String k) {
        String v = o == null ? "" : o.optString(k, "");
        return v == null ? "" : v;
    }

    static ArrayList<ContentProviderOperation> ops(JSONObject c) throws Exception {
        ArrayList<ContentProviderOperation> ops = new ArrayList<>();
        ops.add(ContentProviderOperation.newInsert(RawContacts.CONTENT_URI)
                .withValue(RawContacts.ACCOUNT_TYPE, null)
                .withValue(RawContacts.ACCOUNT_NAME, null).build());

        JSONObject n = c.optJSONObject("n");
        String fn = s(c, "fn");
        ops.add(data(CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE)
                .withValue(CommonDataKinds.StructuredName.DISPLAY_NAME, fn.isEmpty() ? null : fn)
                .withValue(CommonDataKinds.StructuredName.GIVEN_NAME, s(n, "given"))
                .withValue(CommonDataKinds.StructuredName.FAMILY_NAME, s(n, "family"))
                .withValue(CommonDataKinds.StructuredName.MIDDLE_NAME, s(n, "middle"))
                .withValue(CommonDataKinds.StructuredName.PREFIX, s(n, "prefix"))
                .withValue(CommonDataKinds.StructuredName.SUFFIX, s(n, "suffix"))
                .build());

        JSONArray tel = c.optJSONArray("tel");
        for (int i = 0; tel != null && i < tel.length(); i++) {
            JSONObject t = tel.getJSONObject(i);
            ops.add(data(CommonDataKinds.Phone.CONTENT_ITEM_TYPE)
                    .withValue(CommonDataKinds.Phone.NUMBER, s(t, "value"))
                    .withValue(CommonDataKinds.Phone.TYPE, phoneType(s(t, "type"))).build());
        }
        JSONArray email = c.optJSONArray("email");
        for (int i = 0; email != null && i < email.length(); i++) {
            JSONObject e = email.getJSONObject(i);
            ops.add(data(CommonDataKinds.Email.CONTENT_ITEM_TYPE)
                    .withValue(CommonDataKinds.Email.ADDRESS, s(e, "value"))
                    .withValue(CommonDataKinds.Email.TYPE, emailType(s(e, "type"))).build());
        }
        JSONArray adr = c.optJSONArray("adr");
        for (int i = 0; adr != null && i < adr.length(); i++) {
            JSONObject a = adr.getJSONObject(i);
            String type = s(a, "type");
            ops.add(data(CommonDataKinds.StructuredPostal.CONTENT_ITEM_TYPE)
                    .withValue(CommonDataKinds.StructuredPostal.STREET, s(a, "street"))
                    .withValue(CommonDataKinds.StructuredPostal.CITY, s(a, "city"))
                    .withValue(CommonDataKinds.StructuredPostal.REGION, s(a, "region"))
                    .withValue(CommonDataKinds.StructuredPostal.POSTCODE, s(a, "code"))
                    .withValue(CommonDataKinds.StructuredPostal.COUNTRY, s(a, "country"))
                    .withValue(CommonDataKinds.StructuredPostal.TYPE,
                            "work".equals(type) ? CommonDataKinds.StructuredPostal.TYPE_WORK
                            : "other".equals(type) ? CommonDataKinds.StructuredPostal.TYPE_OTHER
                            : CommonDataKinds.StructuredPostal.TYPE_HOME).build());
        }
        if (!s(c, "org").isEmpty() || !s(c, "title").isEmpty()) {
            ops.add(data(CommonDataKinds.Organization.CONTENT_ITEM_TYPE)
                    .withValue(CommonDataKinds.Organization.COMPANY, s(c, "org"))
                    .withValue(CommonDataKinds.Organization.TITLE, s(c, "title")).build());
        }
        JSONArray url = c.optJSONArray("url");
        for (int i = 0; url != null && i < url.length(); i++) {
            ops.add(data(CommonDataKinds.Website.CONTENT_ITEM_TYPE)
                    .withValue(CommonDataKinds.Website.URL, url.getString(i))
                    .withValue(CommonDataKinds.Website.TYPE, CommonDataKinds.Website.TYPE_OTHER).build());
        }
        if (!s(c, "bday").isEmpty()) {
            ops.add(data(CommonDataKinds.Event.CONTENT_ITEM_TYPE)
                    .withValue(CommonDataKinds.Event.START_DATE, s(c, "bday"))
                    .withValue(CommonDataKinds.Event.TYPE, CommonDataKinds.Event.TYPE_BIRTHDAY).build());
        }
        if (!s(c, "note").isEmpty()) {
            ops.add(data(CommonDataKinds.Note.CONTENT_ITEM_TYPE)
                    .withValue(CommonDataKinds.Note.NOTE, s(c, "note")).build());
        }
        JSONObject photo = c.optJSONObject("photo");
        if (photo != null && !s(photo, "b64").isEmpty()) {
            try {
                byte[] b = Base64.decode(s(photo, "b64"), Base64.DEFAULT);
                if (b.length > 0 && b.length < 1024 * 1024) {
                    ops.add(data(CommonDataKinds.Photo.CONTENT_ITEM_TYPE)
                            .withValue(CommonDataKinds.Photo.PHOTO, b).build());
                }
            } catch (IllegalArgumentException e) { /* bad base64: skip the photo */ }
        }
        return ops;
    }

    static void addContacts(String path) throws Exception {
        ContentResolver cr = resolver();
        int added = 0, failed = 0, i = 0;
        try (BufferedReader r = new BufferedReader(
                new InputStreamReader(new FileInputStream(path), "UTF-8"))) {
            String line;
            StringBuilder out = new StringBuilder();
            while ((line = r.readLine()) != null) {
                if (line.trim().isEmpty()) continue;
                try {
                    ContentProviderResult[] res = cr.applyBatch(ContactsContract.AUTHORITY,
                            ops(new JSONObject(line)));
                    if (res.length > 0 && res[0].uri != null) {
                        added++;
                        out.append("ok ").append(i).append('\n');
                    } else {
                        failed++;
                        out.append("fail ").append(i).append(" not saved\n");
                    }
                } catch (Throwable t) {
                    failed++;
                    out.append("fail ").append(i).append(' ')
                       .append(String.valueOf(t).replace('\n', ' ')).append('\n');
                    // The first failure is usually "not allowed": stop early
                    // instead of printing the same error for every contact.
                    if (added == 0 && failed >= 3) break;
                }
                i++;
                if (out.length() > 4096) {
                    System.out.print(out);
                    out.setLength(0);
                }
            }
            System.out.print(out);
        }
        System.out.println("done " + added + " " + failed);
    }

    public static void main(String[] args) throws Exception {
        if (args.length >= 2 && "--add-contacts".equals(args[0])) {
            addContacts(args[1]);
            System.exit(0);
        }
        System.err.println("usage: DataTool --add-contacts FILE");
        System.exit(2);
    }
}
