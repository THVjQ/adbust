"""Data transfer jobs: copying things off an iPhone for the page, and cloning
one iPhone onto another.

Export (POST /data/export {udid, what:[...], password?}):
    photos    pulled straight off the iPhone (AFC, /DCIM), dates kept
    contacts, messages, calls, calendar
              read from an encrypted local backup, which is the only place
              iOS lets a computer read them. As with the deep scan, if the
              iPhone has no backup password the helper sets a random one and
              removes it again afterwards.
    apps      the list of installed App Store apps
The page then fetches each file by index (GET /data/job/<id>/file/<i>,
?jpg=1 turns HEIC photos into JPEG) and calls POST /data/job/<id>/done,
which deletes everything. Unfinished exports are deleted after 3 hours and
on start-up.

Clone (POST /data/clone {from, to, password?}): an encrypted backup of the
old iPhone restored onto the new one, as Finder/Apple Devices does it. The new
iPhone's contents are replaced.
"""

import secrets
import shutil
import tempfile
import threading
import time
from pathlib import Path

from .device import DeviceError, Tools
from . import iosdata

PHOTO_EXT = {".jpg", ".jpeg", ".png", ".gif", ".heic", ".heif", ".dng", ".tif",
             ".tiff", ".webp", ".mov", ".mp4", ".m4v"}
BACKUP_CATS = {"contacts", "messages", "calls", "calendar"}
EXPORT_TTL = 3 * 3600

DB = {
    "contacts": [("HomeDomain", "Library/AddressBook/AddressBook.sqlitedb"),
                 ("HomeDomain", "Library/AddressBook/AddressBookImages.sqlitedb")],
    "messages": [("HomeDomain", "Library/SMS/sms.db")],
    "calls": [("HomeDomain", "Library/CallHistoryDB/CallHistory.storedata")],
    "calendar": [("HomeDomain", "Library/Calendar/Calendar.sqlitedb")],
}


class BackupReader:
    """Pulls single files out of a (possibly encrypted) backup folder.
    Swapped for a fake in the tests."""

    def __init__(self, path, password):
        from pyiosbackup import Backup     # bundled with pymobiledevice3
        self.b = Backup.from_path(Path(path), password or "")

    def extract(self, domain, rel, dest):
        try:
            entry = self.b.get_entry_by_domain_and_path(domain, rel)
            Path(dest).parent.mkdir(parents=True, exist_ok=True)
            Path(dest).write_bytes(entry.read_bytes())
            return True
        except Exception:
            return False


def to_jpeg(path):
    """HEIC/HEIF → JPEG bytes (upright, EXIF kept), or None if not possible."""
    try:
        import io
        import pillow_heif
        from PIL import Image, ImageOps
        pillow_heif.register_heif_opener()
        with Image.open(path) as im:
            exif = im.getexif()
            im = ImageOps.exif_transpose(im).convert("RGB")
            exif[0x0112] = 1           # already rotated
            out = io.BytesIO()
            im.save(out, "JPEG", quality=92, exif=exif.tobytes())
            return out.getvalue()
    except Exception:
        return None


def thumbnail(path, size=240):
    """A small JPEG preview of a photo (HEIC too), or None (videos, damaged)."""
    try:
        import io
        import pillow_heif
        from PIL import Image, ImageOps
        pillow_heif.register_heif_opener()
        with Image.open(path) as im:
            im.draft("RGB", (size * 2, size * 2))      # fast path for big JPEGs
            im = ImageOps.exif_transpose(im).convert("RGB")
            im.thumbnail((size, size))
            out = io.BytesIO()
            im.save(out, "JPEG", quality=70)
            return out.getvalue()
    except Exception:
        return None


def version_tuple(v):
    try:
        return tuple(int(x) for x in str(v).split("."))
    except ValueError:
        return (0,)


class DataJobs:
    def __init__(self, helper, reader_factory=None):
        self.h = helper
        self.reader_factory = reader_factory or BackupReader
        self.exports = {}          # job id -> {"dir": Path, "files": [Path], "ended": t}

    # ---------------------------------------------------------- shared
    def _job(self, kind):
        from .server import Job
        with self.h.lock:
            if any(j.state == "running" for j in self.h.jobs.values()):
                raise DeviceError("busy", "The helper is already busy with another job.")
            self.sweep()
            job = Job(kind)
            self.h.jobs[job.id] = job
            return job

    def sweep(self, now=None):
        now = now or time.time()
        for jid, ex in list(self.exports.items()):
            if ex["ended"] and now - ex["ended"] > EXPORT_TTL:
                self.done(jid)

    def done(self, jid):
        ex = self.exports.pop(jid, None)
        if ex:
            shutil.rmtree(ex["dir"], ignore_errors=True)
        return ex is not None

    def file(self, jid, i):
        ex = self.exports.get(jid)
        if not ex or not (0 <= i < len(ex["files"])):
            return None
        return ex["files"][i]

    def _encrypted_backup(self, job, dev, udid, password, work, p0, p1, stage):
        """Make an encrypted backup of `udid` in work/backup. Returns
        (backup_path, password, enabled_by_us) or None if a password is needed."""
        free = shutil.disk_usage(work).free / 1e9
        if free < self.h.min_free_gb:
            raise DeviceError("error", f"Only {free:.0f} GB free on this computer; "
                              f"a backup needs at least {self.h.min_free_gb} GB "
                              "(often as much as the iPhone has in use).")
        enabled_by_us = ""
        stage("Checking backup encryption…", p0)
        if dev.encryption_on(udid):
            if not password:
                job.state = "needs_password"
                job.message = ("This iPhone already has a backup password. Enter it "
                               "to continue (it's often the old phone's passcode, or "
                               "one the customer set in iTunes years ago).")
                return None
        else:
            password = secrets.token_urlsafe(18)
            stage("Turning on encrypted backup…", p0 + 1,
                  ask="Unlock the iPhone and enter its passcode if asked.")
            dev.set_encryption(udid, True, password, work)
            enabled_by_us = password
        stage("Backing up the iPhone (the slow part)…", p0 + 2,
              ask="Keep the iPhone unlocked and plugged in.")

        def pct(p):
            if job.cancel.is_set():
                job.tools.kill()
            job.progress = p0 + 2 + p * (p1 - p0 - 2) / 100
        dev.backup(udid, work / "backup", pct)
        backup = work / "backup" / udid
        if not backup.exists():
            found = [p for p in (work / "backup").iterdir() if p.is_dir()] \
                if (work / "backup").exists() else []
            if not found:
                raise DeviceError("error", "The backup finished but nothing was written.")
            backup = found[0]
        return backup, password, enabled_by_us

    def _encryption_off(self, job, dev, udid, password, who="the iPhone"):
        job.stage, job.ask = "Turning encrypted backup back off…", \
            f"Enter {who}'s passcode if asked."
        try:
            dev.set_encryption(udid, False, password, self.h._workdir())
        except Exception:
            note = (f"Encrypted backup could not be switched back off on {who}. In "
                    "Finder/Apple Devices, untick 'Encrypt local backup' using the "
                    f"password: {password}")
            job.message = (job.message + " " + note).strip()

    # ---------------------------------------------------------- export
    def start_export(self, body):
        what = [w for w in (body.get("what") or []) if w in
                ("photos", "contacts", "messages", "calls", "calendar", "apps")]
        if not what:
            raise DeviceError("error", "Nothing chosen to copy.")
        udid = self.h._udid(body)
        job = self._job("export")
        threading.Thread(target=self._export, args=(job, udid, what,
                         str(body.get("password") or "")), daemon=True).start()
        return job

    def _export(self, job, udid, what, password):
        tools = Tools()
        job.tools = tools
        dev = self.h.device_factory(tools)
        work = Path(tempfile.mkdtemp(prefix="export-", dir=self.h._workdir()))
        ex = {"dir": work, "files": [], "ended": 0}
        self.exports[job.id] = ex
        res = {"device": {}, "errors": {}}
        enabled_by_us, keep = "", False

        def stage(text, progress=None, ask=""):
            if job.cancel.is_set():
                raise DeviceError("cancelled", "Cancelled.")
            job.stage, job.ask = text, ask
            if progress is not None:
                job.progress = progress

        def add(path):
            ex["files"].append(Path(path))
            return len(ex["files"]) - 1

        need_backup = bool(BACKUP_CATS & set(what))
        finished = False
        try:
            stage("Checking the iPhone…", 1)
            info = dev.info(udid)
            res["device"] = {"name": info.get("DeviceName", ""),
                             "model": info.get("ProductType", ""),
                             "ios": info.get("ProductVersion", ""), "udid": udid}

            if "apps" in what:
                stage("Listing apps…", 2)
                try:
                    apps = dev.apps(udid)
                    res["apps"] = sorted(
                        ({"id": k, "label": v.get("CFBundleDisplayName") or v.get("CFBundleName") or k,
                          "version": v.get("CFBundleShortVersionString", "")}
                         for k, v in (apps or {}).items()
                         if isinstance(v, dict) and v.get("ApplicationType") == "User"),
                        key=lambda a: a["label"].lower())
                except DeviceError as e:
                    res["errors"]["apps"] = str(e)

            p_photos_end = 45 if need_backup else 97
            if "photos" in what:
                stage("Listing photos and videos…", 3)
                listing = [p for p in dev.afc_ls(udid, "DCIM")
                           if Path(p).suffix.lower() in PHOTO_EXT]
                total = max(1, len(listing))
                dest = work / "media"
                dest.mkdir()
                stop = threading.Event()

                def watch():
                    while not stop.wait(1.5):
                        n = sum(1 for _ in dest.rglob("*") if _.is_file())
                        job.progress = 4 + min(1, n / total) * (p_photos_end - 4)
                        job.stage = f"Copying photos and videos off the iPhone… {n} of {len(listing)}"
                        if job.cancel.is_set():
                            tools.kill()
                threading.Thread(target=watch, daemon=True).start()
                stage(f"Copying photos and videos off the iPhone… 0 of {len(listing)}", 4,
                      ask="Keep the iPhone unlocked.")
                try:
                    dev.afc_pull(udid, "DCIM", dest)
                finally:
                    stop.set()
                if job.cancel.is_set():
                    raise DeviceError("cancelled", "Cancelled.")
                photos = []
                for f in sorted(p for p in dest.rglob("*") if p.is_file()):
                    if f.suffix.lower() not in PHOTO_EXT:
                        continue
                    st = f.stat()
                    rel = f.relative_to(dest).as_posix()
                    if not rel.startswith("DCIM/"):
                        rel = "DCIM/" + rel
                    photos.append({"i": add(f), "name": f.name, "rel": rel,
                                   "size": st.st_size, "mtime": int(st.st_mtime),
                                   "heic": f.suffix.lower() in (".heic", ".heif")})
                res["photos"] = photos

            if need_backup:
                got = self._encrypted_backup(job, dev, udid, password, work,
                                             p_photos_end, 88, stage)
                if got is None:
                    return
                backup, password, enabled_by_us = got
                stage("Reading contacts, messages and calls from the backup…", 89)
                reader = self.reader_factory(backup, password)
                db = work / "db"
                for cat in BACKUP_CATS & set(what):
                    try:
                        paths = []
                        for domain, rel in DB[cat]:
                            out = db / rel.rsplit("/", 1)[-1]
                            paths.append(out if reader.extract(domain, rel, out) else None)
                        if not paths[0]:
                            res["errors"][cat] = "Not in the backup."
                            continue
                        if cat == "contacts":
                            res["contacts"] = iosdata.read_contacts(paths[0], paths[1])
                        elif cat == "messages":
                            msgs, atts = iosdata.read_messages(paths[0])
                            stage("Copying message photos and attachments…", 92)
                            adir = work / "attachments"
                            for m in msgs:
                                for a in m["attachments"]:
                                    rel = atts.get(a["id"])
                                    name = f"{a['id']}-{Path(a['name']).name}"[:120]
                                    out = adir / name
                                    if rel and (out.exists() or reader.extract("MediaDomain", rel, out)):
                                        a["file"] = name
                                        a["i"] = add(out)
                                        a["size"] = out.stat().st_size
                                m["attachments"] = [a for a in m["attachments"] if "i" in a]
                            res["messages"] = msgs
                        elif cat == "calls":
                            res["calls"] = iosdata.read_calls(paths[0])
                        elif cat == "calendar":
                            res["calendar"] = iosdata.read_calendar(paths[0])
                    except Exception as e:
                        res["errors"][cat] = f"Couldn't read it: {type(e).__name__}"
                shutil.rmtree(work / "backup", ignore_errors=True)
                shutil.rmtree(db, ignore_errors=True)
            res["at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            job.result = res
            finished = True
            keep = True
        except DeviceError as e:
            job.state = "cancelled" if e.code == "cancelled" or job.cancel.is_set() else "error"
            job.message = str(e)
        except Exception as e:
            job.state = "error"
            job.message = f"{type(e).__name__}: {e}"[:300]
        finally:
            if enabled_by_us:
                self._encryption_off(job, dev, udid, enabled_by_us)
            shutil.rmtree(work / "backup", ignore_errors=True)
            if not keep:
                self.done(job.id)
            else:
                ex["ended"] = time.time()
            job.ask = ""
            # Only now: the page moves on as soon as it sees "done".
            if finished:
                job.progress, job.stage = 100, "Ready."
                job.state = "done"

    # ---------------------------------------------------------- clone
    def start_clone(self, body):
        src, dst = str(body.get("from") or ""), str(body.get("to") or "")
        for u in (src, dst):
            self.h._udid({"udid": u})            # validates the format
        if not src or not dst or src == dst:
            raise DeviceError("error", "Pick two different iPhones.")
        job = self._job("clone")
        threading.Thread(target=self._clone, args=(job, src, dst,
                         str(body.get("password") or "")), daemon=True).start()
        return job

    def _clone(self, job, src, dst, password):
        tools = Tools()
        job.tools = tools
        dev = self.h.device_factory(tools)
        work = Path(tempfile.mkdtemp(prefix="clone-", dir=self.h._workdir()))
        enabled_by_us = ""
        restored = False

        def stage(text, progress=None, ask=""):
            if job.cancel.is_set():
                raise DeviceError("cancelled", "Cancelled.")
            job.stage, job.ask = text, ask
            if progress is not None:
                job.progress = progress

        try:
            stage("Checking both iPhones…", 1)
            a, b = dev.info(src), dev.info(dst)
            if version_tuple(b.get("ProductVersion")) < version_tuple(a.get("ProductVersion")):
                raise DeviceError("error", f"The new iPhone has iOS {b.get('ProductVersion')}, "
                                  f"older than the old one's iOS {a.get('ProductVersion')}. "
                                  "Update the new iPhone first (Settings → General → "
                                  "Software Update), then start again.")
            got = self._encrypted_backup(job, dev, src, password, work, 2, 55, stage)
            if got is None:
                return
            backup, password, enabled_by_us = got
            stage("Putting everything onto the new iPhone…", 56,
                  ask="Keep the NEW iPhone unlocked. Find My must be off on it.")

            def pct(p):
                if job.cancel.is_set():
                    tools.kill()
                job.progress = 56 + p * 0.38
            dev.restore(dst, work / "backup", src, password, pct)
            restored = True
            job.result = {"from": {"name": a.get("DeviceName", ""), "ios": a.get("ProductVersion", "")},
                          "to": {"name": b.get("DeviceName", ""), "ios": b.get("ProductVersion", "")}}
        except DeviceError as e:
            job.state = "cancelled" if e.code == "cancelled" or job.cancel.is_set() else "error"
            job.message = str(e)
        except Exception as e:
            job.state = "error"
            job.message = f"{type(e).__name__}: {e}"[:300]
        finally:
            shutil.rmtree(work, ignore_errors=True)
            if enabled_by_us:
                self._encryption_off(job, dev, src, enabled_by_us, "the old iPhone")
                if restored:
                    # The new iPhone took the old one's backup settings, so it
                    # now has our password too. Wait for it to restart.
                    job.stage = "Waiting for the new iPhone to restart…"
                    job.ask = "Unlock the new iPhone when it has restarted."
                    ok = False
                    for _ in range(60):
                        try:
                            dev.info(dst)
                            ok = True
                            break
                        except DeviceError:
                            time.sleep(self.h.poll_s)
                    if ok:
                        self._encryption_off(job, dev, dst, enabled_by_us, "the new iPhone")
                    else:
                        job.message = (job.message + " The new iPhone has backup encryption on "
                                       "with the password: " + enabled_by_us + " — turn it off "
                                       "in Finder/Apple Devices when convenient.").strip()
            job.ask = ""
            if restored and job.state == "running":
                job.progress, job.stage = 100, "Done."
                job.state = "done"
