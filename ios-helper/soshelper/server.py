"""The localhost API the adbust page talks to.

    GET  /health            {helper, version}              (no Origin needed)
    GET  /ios/status        helper version + connected iPhone and its state
    POST /ios/hello         -> {token}; the page keeps it and sends it back
    POST /ios/pair          ask the iPhone to trust this computer
    POST /ios/devtest       auto readings for the post-repair test (1.4.0+)
    POST /ios/scan/quick    apps, profiles, supervision, jailbreak hints
    POST /ios/scan/deep     encrypted backup + MVT; -> {job}
    GET  /ios/job/<id>      progress / result
    POST /ios/job/<id>/cancel
    GET  /ios/devices       every connected iPhone, each with its own state
    POST /data/export       copy things off an iPhone (see transfer.py) -> {job}
    POST /data/clone        old iPhone -> new iPhone (backup + restore) -> {job}
    GET  /ios/firmware      the signed IPSW this iPhone would get (?udid=)
    POST /ios/restore       flash it: {udid, mode: update|erase} -> {job}
    GET  /data/job/<id>/file/<i>[?jpg=1]   one exported file
    GET  /data/job/<id>/file/<i>?thumb=1   a small JPEG preview of a photo (1.2.0+)
    POST /data/job/<id>/done               delete the export now

Who may call it:
* It listens on 127.0.0.1 only.
* The Host header must be 127.0.0.1/localhost on our port (stops DNS
  rebinding: a hostile site resolving its own name to 127.0.0.1).
* The Origin must be on the allowlist (the adbust site, plus localhost for
  development). Browsers set Origin themselves; a page can't fake it.
* Everything except /health, /ios/status and /ios/hello also needs the token
  from /ios/hello in X-Helper-Token.
"""

import json
import os
import re
import secrets
import shutil
import sys
import tempfile
import threading
import time
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from . import VERSION
from .device import Device, DeviceError, Mvt, Tools
from .scan import analyse, mvt_findings
from .restore import RestoreJobs
from .transfer import DataJobs, thumbnail, to_jpeg

PORT = int(os.environ.get("SOS_HELPER_PORT", "47320"))
DEFAULT_ORIGINS = [
    "https://adb.thvjq.com.au",
    "http://localhost:8017", "http://127.0.0.1:8017",
]
MAX_BODY = 4 * 1024 * 1024
MIN_FREE_GB = 10


def data_dir():
    if os.environ.get("SOS_HELPER_DATA"):
        d = Path(os.environ["SOS_HELPER_DATA"])
    elif os.name == "nt":
        d = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "SOS iOS Helper"
    elif sys.platform == "darwin":
        d = Path.home() / "Library/Application Support/SOS iOS Helper"
    else:
        d = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local/share")) \
            / "sos-ios-helper"
    d.mkdir(parents=True, exist_ok=True)
    return d


class Config:
    def __init__(self, root):
        self.root = root
        self.path = root / "config.json"
        try:
            doc = json.loads(self.path.read_text("utf-8"))
        except (OSError, ValueError):
            doc = {}
        if not re.fullmatch(r"[A-Za-z0-9_-]{32,}", str(doc.get("token", ""))):
            doc["token"] = secrets.token_urlsafe(32)
        extra = [o.strip() for o in
                 os.environ.get("SOS_HELPER_ORIGINS", "").split(",") if o.strip()]
        doc.setdefault("origins", [])
        self.token = doc["token"]
        self.origins = set(DEFAULT_ORIGINS) | set(doc["origins"]) | set(extra)
        self.path.write_text(json.dumps(doc, indent=1), "utf-8")
        try:
            os.chmod(self.path, 0o600)
        except OSError:
            pass


class Job:
    def __init__(self, kind):
        self.id = uuid.uuid4().hex[:12]
        self.kind = kind
        self.state = "running"     # running | done | error | cancelled | needs_password
        self.stage = "Starting…"
        self.progress = 0.0
        self.message = ""
        self.ask = ""              # what the tech must do on the iPhone now
        self.result = None
        self.started = time.time()
        self.cancel = threading.Event()
        self.tools = None

    def view(self):
        return {"id": self.id, "kind": self.kind, "state": self.state,
                "stage": self.stage, "progress": round(self.progress, 1),
                "message": self.message, "ask": self.ask,
                "elapsed": int(time.time() - self.started),
                "result": self.result}


class Helper:
    """Device logic behind the HTTP layer; `device_factory(tools)` and
    `mvt_factory(tools)` are swapped for fakes in the tests."""

    def __init__(self, root, device_factory=None, mvt_factory=None):
        self.root = root
        self.config = Config(root)
        self.device_factory = device_factory or (lambda tools=None: Device(tools))
        self.mvt_factory = mvt_factory or (
            lambda tools=None: Mvt(tools or Tools({"MVT_DATA_FOLDER":
                                                   str(root / "mvt")})))
        self.device = self.device_factory()
        self.jobs = {}
        self.lock = threading.Lock()
        self.work = root / "work"
        self.min_free_gb = MIN_FREE_GB
        self.poll_s = 10
        self.data = DataJobs(self)
        self.restore = RestoreJobs(self)
        # Anything left from a crash is customer data: delete on start.
        shutil.rmtree(self.work, ignore_errors=True)

    # ------------------------------------------------------------ status
    def status(self):
        out = {"helper": "sos-ios-helper", "version": VERSION, "devices": [],
               "state": "none", "message": "No iPhone connected.",
               "busy": any(j.state == "running" for j in self.jobs.values())}
        try:
            devs = self.device.list()
        except DeviceError as e:
            out.update(state=e.code, message=str(e))
            return out
        out["devices"] = devs
        if not devs:
            return out
        d = devs[0]
        try:
            info = self.device.info(d["udid"])
            d.update(name=info.get("DeviceName", d.get("name", "")),
                     model=info.get("ProductType", d.get("model", "")),
                     ios=info.get("ProductVersion", d.get("ios", "")))
            out.update(state="ready", message="iPhone connected and trusted.")
        except DeviceError as e:
            out.update(state=e.code, message=str(e))
        out["device"] = d
        return out

    def devices(self):
        """Every iPhone on USB, each with its own state (ready/trust/locked…)."""
        out = []
        for d in self.device.list():
            try:
                info = self.device.info(d["udid"])
                d.update(name=info.get("DeviceName", d.get("name", "")),
                         model=info.get("ProductType", d.get("model", "")),
                         ios=info.get("ProductVersion", d.get("ios", "")),
                         state="ready", message="")
            except DeviceError as e:
                d.update(state=e.code, message=str(e))
            out.append(d)
        return {"version": VERSION, "devices": out,
                "busy": any(j.state == "running" for j in self.jobs.values())}

    def _udid(self, body):
        udid = str(body.get("udid") or "")
        if udid:
            if not re.fullmatch(r"[0-9A-Fa-f-]{20,64}", udid):
                raise DeviceError("error", "bad device id")
            return udid
        devs = self.device.list()
        if not devs:
            raise DeviceError("none", "No iPhone connected.")
        return devs[0]["udid"]

    def pair(self, body):
        udid = self._udid(body)
        try:
            self.device.info(udid)
            return {"state": "ready", "message": "Already trusted."}
        except DeviceError:
            pass
        try:
            self.device.pair(udid)
            return {"state": "ready", "message": "Trusted."}
        except DeviceError as e:
            return {"state": e.code, "message": str(e)}

    # ------------------------------------------------------------ device test
    def devtest(self, body):
        """Auto readings for the post-repair test: identity, battery health,
        cycle count and panic-log count. Each extra reading is best-effort so
        a locked/old iPhone still returns what it can."""
        udid = self._udid(body)
        info = self.device.info(udid)
        out = {
            "model": info.get("ProductType", ""),
            "name": info.get("DeviceName", ""),
            "ios": info.get("ProductVersion", ""),
            "serial": info.get("SerialNumber", ""),
            "imei": info.get("InternationalMobileEquipmentIdentity")
                    or info.get("InternationalMobileEquipmentIdentity2") or "",
            "activation_state": info.get("ActivationState", ""),
        }
        try:
            out["battery"] = self.device.battery_health(udid)
        except DeviceError as e:
            out["battery_error"] = e.code
        try:
            out["panics"] = self.device.panic_count(udid)
        except DeviceError:
            pass
        return out

    # ------------------------------------------------------------ quick
    def quick(self, body):
        udid = self._udid(body)
        info = self.device.info(udid)
        apps = self.device.apps(udid)
        try:
            profiles = self.device.profiles(udid)
        except DeviceError:
            profiles = {}
        cloud = self.device.cloud_configuration(udid)
        res = analyse(info, apps, profiles, cloud, body.get("iocs"))
        res["checked"] = [
            "Installed apps and how each was signed (App Store, TestFlight, "
            "enterprise, developer)",
            "Jailbreak and sideloading tools",
            "Configuration profiles (MDM, VPN, proxy, certificates)",
            "Supervision / device management",
            "App identifiers against the stalkerware and spyware lists",
        ]
        res["at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        return res

    # ------------------------------------------------------------ deep
    def start_deep(self, body):
        with self.lock:
            if any(j.state == "running" for j in self.jobs.values()):
                raise DeviceError("busy", "A deep scan is already running.")
            job = Job("deep")
            self.jobs[job.id] = job
        udid = self._udid(body)
        password = str(body.get("password") or "")
        threading.Thread(target=self._deep, args=(job, udid, password),
                         daemon=True).start()
        return job

    def _deep(self, job, udid, password):
        tools = Tools()
        job.tools = tools
        dev = self.device_factory(tools)
        mvt = self.mvt_factory(Tools({"MVT_DATA_FOLDER": str(self.root / "mvt")}))
        work = Path(tempfile.mkdtemp(prefix="deep-", dir=self._workdir()))
        enabled_by_us = ""
        finished = False

        def stage(text, progress=None, ask=""):
            if job.cancel.is_set():
                raise DeviceError("cancelled", "Cancelled.")
            job.stage, job.ask = text, ask
            if progress is not None:
                job.progress = progress

        try:
            stage("Checking the iPhone…", 1)
            dev.info(udid)
            free = shutil.disk_usage(work).free / 1e9
            if free < self.min_free_gb:
                raise DeviceError("error", f"Only {free:.0f} GB free on this "
                                  f"computer; a full backup needs at least "
                                  f"{self.min_free_gb} GB (often much more).")

            stage("Checking backup encryption…", 2)
            if dev.encryption_on(udid):
                if not password:
                    job.state = "needs_password"
                    job.message = ("This iPhone already has an encrypted-backup "
                                   "password. Enter it to continue, or skip the "
                                   "deep scan.")
                    return
            else:
                password = secrets.token_urlsafe(18)
                stage("Turning on encrypted backup…", 3,
                      ask="Unlock the iPhone and enter its passcode if asked.")
                dev.set_encryption(udid, True, password, work)
                enabled_by_us = password

            stage("Updating spyware indicators…", 5)
            try:
                mvt.download_iocs()
            except DeviceError as e:
                job.message = f"Couldn't update MVT indicators ({e}); using " \
                              "the last downloaded set."

            stage("Backing up the iPhone (this is the slow part)…", 6,
                  ask="Keep the iPhone unlocked and plugged in.")

            def pct(p):
                if job.cancel.is_set():
                    tools.kill()
                job.progress = 6 + p * 0.70
            dev.backup(udid, work / "backup", pct)
            backup = work / "backup" / udid
            if not backup.exists():
                found = [p for p in (work / "backup").iterdir() if p.is_dir()]
                if not found:
                    raise DeviceError("error", "The backup finished but no "
                                               "backup folder was written.")
                backup = found[0]

            stage("Decrypting the backup…", 77)
            mvt.decrypt(backup, work / "decrypted", password)
            shutil.rmtree(backup, ignore_errors=True)   # free the space early

            stage("Checking with MVT (Mobile Verification Toolkit)…", 87)
            mvt.check(work / "decrypted", work / "mvt")
            res = mvt_findings(work / "mvt")
            res["at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            job.result = res
            job.progress = 98
            finished = True
        except DeviceError as e:
            job.state = "cancelled" if e.code == "cancelled" or job.cancel.is_set() \
                else "error"
            job.message = str(e)
        except Exception as e:  # never leave a job "running" forever
            job.state = "error"
            job.message = f"{type(e).__name__}: {e}"[:300]
        finally:
            if enabled_by_us:
                job.stage, job.ask = "Turning encrypted backup back off…", \
                    "Enter the iPhone passcode if asked."
                try:
                    dev.set_encryption(udid, False, enabled_by_us, work)
                except Exception:
                    # Tell the tech, so the customer isn't left with a
                    # password they never chose.
                    note = ("Encrypted backup could not be switched back off. "
                            "In Finder/Apple Devices, untick 'Encrypt local "
                            f"backup' using the password: {enabled_by_us}")
                    job.message = (job.message + " " + note).strip()
            shutil.rmtree(work, ignore_errors=True)
            job.ask = ""
            # "done" only after encryption is back off: the page stops
            # polling (and stops showing "enter the passcode") once it sees it.
            if finished:
                job.progress = 100
                job.stage = "Done."
                job.state = "done"

    def _workdir(self):
        self.work.mkdir(parents=True, exist_ok=True)
        return self.work

    def cancel(self, jid):
        job = self.jobs.get(jid)
        if not job:
            return None
        job.cancel.set()
        if job.tools:
            job.tools.kill()
        return job


class Handler(BaseHTTPRequestHandler):
    helper: Helper = None
    server_version = "sos-ios-helper"

    def log_message(self, fmt, *args):
        if os.environ.get("SOS_HELPER_VERBOSE") == "1":
            super().log_message(fmt, *args)

    # ------------------------------------------------------------ guards
    def _origin_ok(self):
        return self.headers.get("Origin", "") in self.helper.config.origins

    def _host_ok(self):
        host = (self.headers.get("Host") or "").lower()
        port = self.server.server_address[1]
        return host in (f"127.0.0.1:{port}", f"localhost:{port}")

    def _cors(self):
        o = self.headers.get("Origin", "")
        if o in self.helper.config.origins:
            self.send_header("Access-Control-Allow-Origin", o)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Headers",
                             "Content-Type, X-Helper-Token")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            # Chrome's Private Network Access / Local Network Access: a public
            # https page reaching 127.0.0.1 needs this on the preflight.
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Access-Control-Max-Age", "600")

    def _send(self, obj, status=HTTPStatus.OK):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self._cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _gate(self, token=True):
        if not self._host_ok():
            self._send({"error": "bad host"}, HTTPStatus.FORBIDDEN)
            return False
        if not self._origin_ok():
            self._send({"error": "origin not allowed"}, HTTPStatus.FORBIDDEN)
            return False
        if token and not secrets.compare_digest(
                self.headers.get("X-Helper-Token", ""), self.helper.config.token):
            self._send({"error": "token required"}, HTTPStatus.UNAUTHORIZED)
            return False
        return True

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n < 0 or n > MAX_BODY:
            raise ValueError("body too large")
        if not n:
            return {}
        doc = json.loads(self.rfile.read(n))
        if not isinstance(doc, dict):
            raise ValueError("body must be an object")
        return doc

    def _file(self, jid, i, jpg, thumb=False):
        path = self.helper.data.file(jid, i)
        if path is None or not path.is_file():
            return self._send({"error": "no such file"}, HTTPStatus.NOT_FOUND)
        name = path.name
        data = None
        if thumb:
            data = thumbnail(path)
            if data is None:                 # a video, or not a picture: no preview
                self.send_response(HTTPStatus.NO_CONTENT)
                self._cors()
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                return
            name = path.stem + "-preview.jpg"
        elif jpg and path.suffix.lower() in (".heic", ".heif"):
            data = to_jpeg(path)
            if data is not None:
                name = path.stem + ".jpg"
        size = len(data) if data is not None else path.stat().st_size
        self.send_response(HTTPStatus.OK)
        self._cors()
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(size))
        self.send_header("X-File-Name", re.sub(r"[^\x20-\x7e]", "_", name))
        self.send_header("Access-Control-Expose-Headers", "X-File-Name, Content-Length")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if data is not None:
            self.wfile.write(data)
            return
        with open(path, "rb") as f:
            while True:
                chunk = f.read(1024 * 1024)
                if not chunk:
                    break
                self.wfile.write(chunk)

    # ------------------------------------------------------------ verbs
    def do_OPTIONS(self):
        if not self._host_ok() or not self._origin_ok():
            self.send_response(HTTPStatus.FORBIDDEN)
            self.end_headers()
            return
        self.send_response(HTTPStatus.NO_CONTENT)
        self._cors()
        self.end_headers()

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/health":
            if not self._host_ok():
                return self._send({"error": "bad host"}, HTTPStatus.FORBIDDEN)
            return self._send({"helper": "sos-ios-helper", "version": VERSION})
        if path == "/ios/status":
            if self._gate(token=False):
                self._send(self.helper.status())
            return
        if path == "/ios/devices":
            if not self._gate():
                return
            try:
                return self._send(self.helper.devices())
            except DeviceError as e:
                return self._send({"error": str(e), "code": e.code,
                                   "devices": []}, HTTPStatus.OK)
        if path == "/ios/firmware":
            if not self._gate():
                return
            try:
                q = dict(p.split("=", 1) for p in self.path.partition("?")[2].split("&") if "=" in p)
                return self._send(self.helper.restore.firmware_for({"udid": q.get("udid", "")}))
            except DeviceError as e:
                return self._send({"error": str(e), "code": e.code}, HTTPStatus.CONFLICT)
        if path == "/ios/firmware/cache":
            if not self._gate():
                return
            return self._send(self.helper.restore.cache_status())
        m = re.fullmatch(r"/data/job/([0-9a-f]{12})/file/(\d+)", path)
        if m:
            if not self._gate():
                return
            q = self.path.partition("?")[2].split("&")
            return self._file(m.group(1), int(m.group(2)), "jpg=1" in q, "thumb=1" in q)
        m = re.fullmatch(r"/ios/job/([0-9a-f]{12})", path)
        if m:
            if not self._gate():
                return
            job = self.helper.jobs.get(m.group(1))
            return self._send(job.view() if job else {"error": "no such job"},
                              HTTPStatus.OK if job else HTTPStatus.NOT_FOUND)
        self._send({"error": "not found"}, HTTPStatus.NOT_FOUND)

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if path == "/ios/hello":
            if self._gate(token=False):
                self._send({"token": self.helper.config.token,
                            "version": VERSION})
            return
        if not self._gate():
            return
        try:
            body = self._body()
        except (ValueError, json.JSONDecodeError) as e:
            return self._send({"error": str(e)}, HTTPStatus.BAD_REQUEST)
        try:
            if path == "/ios/pair":
                return self._send(self.helper.pair(body))
            if path == "/ios/devtest":
                return self._send(self.helper.devtest(body))
            if path == "/ios/scan/quick":
                return self._send(self.helper.quick(body))
            if path == "/ios/scan/deep":
                return self._send({"job": self.helper.start_deep(body).id})
            if path == "/ios/restore":
                return self._send({"job": self.helper.restore.start(body).id})
            if path == "/data/export":
                return self._send({"job": self.helper.data.start_export(body).id})
            if path == "/data/clone":
                return self._send({"job": self.helper.data.start_clone(body).id})
            m = re.fullmatch(r"/data/job/([0-9a-f]{12})/done", path)
            if m:
                return self._send({"ok": self.helper.data.done(m.group(1))})
            m = re.fullmatch(r"/ios/job/([0-9a-f]{12})/cancel", path)
            if m:
                job = self.helper.cancel(m.group(1))
                return self._send(job.view() if job else {"error": "no such job"},
                                  HTTPStatus.OK if job else HTTPStatus.NOT_FOUND)
        except DeviceError as e:
            return self._send({"error": str(e), "code": e.code},
                              HTTPStatus.CONFLICT)
        self._send({"error": "not found"}, HTTPStatus.NOT_FOUND)


def serve(port=PORT, root=None):
    Handler.helper = Helper(root or data_dir())
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"SOS iOS Helper {VERSION} on http://127.0.0.1:{port}", flush=True)
    srv.serve_forever()
