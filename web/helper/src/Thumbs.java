import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.media.MediaMetadataRetriever;
import android.util.Base64;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.FileInputStream;
import java.io.InputStreamReader;

/**
 * Small previews of photos and videos for the data-transfer page's picker:
 *   CLASSPATH=/data/local/tmp/adbust-data.dex app_process / Thumbs FILE
 *
 * FILE holds one path per line. For each line N (from 0) prints either
 *   "t N DURATION_MS BASE64_JPEG"   (DURATION_MS is 0 for photos)
 * or
 *   "x N"                            (couldn't make one)
 * then "done". Previews are at most 240 px on the long side.
 */
public class Thumbs {
    static final int MAX = 240;

    static Bitmap scaled(Bitmap b) {
        if (b == null) return null;
        int w = b.getWidth(), h = b.getHeight();
        float k = Math.min(1f, (float) MAX / Math.max(w, h));
        if (k >= 1f) return b;
        return Bitmap.createScaledBitmap(b, Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)), true);
    }

    static Bitmap photo(String path) throws Exception {
        BitmapFactory.Options o = new BitmapFactory.Options();
        o.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(path, o);
        if (o.outWidth <= 0) return null;
        int sample = 1;
        while (Math.max(o.outWidth, o.outHeight) / (sample * 2) >= MAX) sample *= 2;
        o = new BitmapFactory.Options();
        o.inSampleSize = sample;
        Bitmap b = scaled(BitmapFactory.decodeFile(path, o));
        if (b == null) return null;
        int rot = 0;
        try {
            switch (new ExifInterface(path).getAttributeInt(ExifInterface.TAG_ORIENTATION, 1)) {
                case ExifInterface.ORIENTATION_ROTATE_90: rot = 90; break;
                case ExifInterface.ORIENTATION_ROTATE_180: rot = 180; break;
                case ExifInterface.ORIENTATION_ROTATE_270: rot = 270; break;
            }
        } catch (Throwable t) { /* no EXIF */ }
        if (rot != 0) {
            Matrix m = new Matrix();
            m.postRotate(rot);
            b = Bitmap.createBitmap(b, 0, 0, b.getWidth(), b.getHeight(), m, true);
        }
        return b;
    }

    public static void main(String[] args) throws Exception {
        if (args.length < 1) {
            System.err.println("usage: Thumbs FILE");
            System.exit(2);
        }
        BufferedReader r = new BufferedReader(new InputStreamReader(new FileInputStream(args[0]), "UTF-8"));
        String path;
        int n = 0;
        while ((path = r.readLine()) != null) {
            int i = n++;
            path = path.trim();
            if (path.isEmpty()) { System.out.println("x " + i); continue; }
            try {
                long dur = 0;
                Bitmap b;
                if (path.matches("(?i).*\\.(mp4|mov|m4v|3gp|mkv|webm|avi)$")) {
                    MediaMetadataRetriever mm = new MediaMetadataRetriever();
                    try {
                        mm.setDataSource(path);
                        String d = mm.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
                        if (d != null) dur = Long.parseLong(d);
                        b = scaled(mm.getFrameAtTime(1000000, MediaMetadataRetriever.OPTION_CLOSEST_SYNC));
                    } finally {
                        mm.release();
                    }
                } else {
                    b = photo(path);
                }
                if (b == null) { System.out.println("x " + i); continue; }
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                b.compress(Bitmap.CompressFormat.JPEG, 70, out);
                System.out.println("t " + i + " " + dur + " " + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP));
            } catch (Throwable t) {
                System.out.println("x " + i);
            }
            System.out.flush();
        }
        System.out.println("done");
    }
}
