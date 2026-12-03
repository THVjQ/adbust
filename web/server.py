"""adbust web: serves the site and the shared bad-app database.

The phone never talks to this server. The browser talks to the phone over
WebUSB; this only hands out the page and keeps the list of apps that people
caught popping up and removed.

    python3 web/server.py            # http://localhost:8017
    ADBUST_PORT=8017 ADBUST_DATA=/data python3 web/server.py

Standard library only.
"""

import gzip
import json
import os
import re
import sqlite3
import threading
import sys
import urllib.error
import urllib.request
import time
from datetime import datetime, timedelta, timezone
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import threatintel

HERE = Path(__file__).resolve().parent
STATIC = HERE / "static"
DATA = Path(os.environ.get("ADBUST_DATA", HERE / "data"))
PORT = int(os.environ.get("ADBUST_PORT", "8017"))

PKG_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$")
CLIENT_RE = re.compile(r"^[A-Za-z0-9-]{8,64}$")
# A phone is a hash of its serial, made in the browser; the serial never leaves.
PHONE_RE = re.compile(r"^[0-9a-f]{16}$")

# Never accept reports for these, whatever the browser says: a poisoned
# list must not be able to tell the next person to remove core system apps.
PROTECTED_PREFIXES = (
    "android", "com.android.", "com.google.android.gms",
    "com.google.android.gsf", "com.google.android.packageinstaller",
    "com.google.android.permissioncontroller", "com.google.android.webview",
    "com.samsung.android.", "com.sec.android.", "com.qualcomm.",
    "com.mediatek.", "com.miui.", "com.xiaomi.", "com.oppo.", "com.oplus.",
    "com.coloros.", "com.vivo.", "com.motorola.", "com.oneplus.",
    "com.transsion.", "com.heytap.", "com.honor.", "com.hihonor.",
)

# One browser can report at most this many apps a day; one IP, a few times that.
MAX_PER_CLIENT_DAY = 200
MAX_PER_IP_DAY = 600
MAX_BODY = 64 * 1024

# Usage events the page may send. No IPs are kept for these; the client id is
# a random per-browser id, so "people" means "different browsers".
USAGE_EVENTS = ("visit", "connect", "remove", "protect", "sort",
                "scan", "clean", "ios", "transfer")
MAX_USAGE_PER_CLIENT_DAY = 50
PAGES = {"/adware": "/adware.html", "/security": "/security.html",
         "/data": "/data.html", "/restore": "/restore.html",
         "/devtest": "/devtest.html", "/screentest": "/screentest.html"}
_ASSET_RE = re.compile(r'(src|href)="([\w.-]+\.(?:js|css))(?:\?v=[\w]+)?"')
_fp_cache = {}


def _fingerprint(f):
    """First 10 hex of the file's SHA-256, cached until the file changes."""
    import hashlib
    try:
        st = f.stat()
    except OSError:
        return None
    key = (str(f), st.st_mtime_ns, st.st_size)
    if key not in _fp_cache:
        _fp_cache[key] = hashlib.sha256(f.read_bytes()).hexdigest()[:10]
    return _fp_cache[key]


def versioned(page):
    """The page's HTML with ?v=<fingerprint> on its local .js/.css files."""
    try:
        html = page.read_text(encoding="utf-8")
    except OSError:
        return None

    def sub(m):
        fp = _fingerprint(STATIC / m.group(2))
        return f'{m.group(1)}="{m.group(2)}?v={fp}"' if fp else m.group(0)
    return _ASSET_RE.sub(sub, html).encode("utf-8")


def _now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


class Store:
    def __init__(self, path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(str(path), check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.lock = threading.Lock()
        with self.conn:
            self.conn.executescript("""
                CREATE TABLE IF NOT EXISTS apps (
                    pkg TEXT PRIMARY KEY,
                    label TEXT NOT NULL DEFAULT '',
                    first_seen TEXT NOT NULL,
                    last_seen TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS reports (
                    pkg TEXT NOT NULL,
                    client TEXT NOT NULL,
                    ip TEXT NOT NULL,
                    how TEXT NOT NULL,
                    at TEXT NOT NULL,
                    PRIMARY KEY (pkg, client)
                );
                CREATE INDEX IF NOT EXISTS reports_at ON reports(at);
                CREATE TABLE IF NOT EXISTS usage (
                    event TEXT NOT NULL,
                    client TEXT NOT NULL,
                    at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS usage_at ON usage(at);
                CREATE TABLE IF NOT EXISTS good (
                    pkg TEXT NOT NULL,
                    client TEXT NOT NULL,
                    label TEXT NOT NULL DEFAULT '',
                    at TEXT NOT NULL,
                    PRIMARY KEY (pkg, client)
                );
            """)
            cols = [r[1] for r in self.conn.execute("PRAGMA table_info(usage)")]
            if "phone" not in cols:  # added 2026-10-22
                self.conn.execute("ALTER TABLE usage ADD COLUMN phone "
                                  "TEXT NOT NULL DEFAULT ''")

    def badapps(self):
        """The shared list, in the same shape as the repo's badapps.json so
        the desktop adbust can sync from it (ADBUST_DB_URL)."""
        with self.lock:
            rows = self.conn.execute("""
                SELECT a.pkg, a.label, a.first_seen, a.last_seen,
                       COUNT(r.client) AS reports
                FROM apps a JOIN reports r ON r.pkg = a.pkg
                WHERE a.pkg NOT IN (SELECT pkg FROM good)
                GROUP BY a.pkg ORDER BY reports DESC, a.pkg
            """).fetchall()
        return {
            "schema": 1,
            "updated": _now()[:10],
            "apps": [{
                "pkg": r["pkg"], "label": r["label"],
                "category": "popup ads", "action": "uninstall",
                "notes": "caught popping up and removed",
                "added": r["first_seen"][:10], "last_seen": r["last_seen"][:10],
                "added_at": r["first_seen"] + "Z",
                "reports": r["reports"],
            } for r in rows],
        }

    def report(self, items, client, ip):
        """Record removals. Each browser counts once per app, so reports is
        the number of different people who removed it."""
        day_ago = datetime.fromtimestamp(time.time() - 86400, timezone.utc) \
            .strftime("%Y-%m-%d %H:%M:%S")
        now = _now()
        accepted = 0
        with self.lock, self.conn:
            by_client = self.conn.execute(
                "SELECT COUNT(*) FROM reports WHERE client=? AND at>?",
                (client, day_ago)).fetchone()[0]
            by_ip = self.conn.execute(
                "SELECT COUNT(*) FROM reports WHERE ip=? AND at>?",
                (ip, day_ago)).fetchone()[0]
            for it in items:
                if by_client >= MAX_PER_CLIENT_DAY or by_ip >= MAX_PER_IP_DAY:
                    break
                pkg = str(it.get("pkg") or "")
                if not PKG_RE.match(pkg) or len(pkg) > 200 or \
                        pkg.startswith(PROTECTED_PREFIXES):
                    continue
                label = str(it.get("label") or "")[:120]
                how = it.get("how") if it.get("how") in ("popup", "manual") \
                    else "database"
                cur = self.conn.execute(
                    "INSERT OR IGNORE INTO reports (pkg,client,ip,how,at) "
                    "VALUES (?,?,?,?,?)", (pkg, client, ip, how, now))
                self.conn.execute(
                    "INSERT INTO apps (pkg,label,first_seen,last_seen) "
                    "VALUES (?,?,?,?) ON CONFLICT(pkg) DO UPDATE SET "
                    "last_seen=excluded.last_seen, label=CASE WHEN "
                    "excluded.label!='' THEN excluded.label ELSE label END",
                    (pkg, label, now, now))
                if cur.rowcount:
                    accepted += 1
                    by_client += 1
                    by_ip += 1
        return accepted

    def goodapps(self):
        """Database apps someone sorted as good. They drop out of badapps(),
        so no phone gets them flagged or pre-ticked for removal any more."""
        with self.lock:
            rows = self.conn.execute("""
                SELECT g.pkg, COALESCE(a.label, MAX(g.label)) AS label,
                       a.first_seen, MIN(g.at) AS marked,
                       (SELECT COUNT(*) FROM reports r WHERE r.pkg = g.pkg)
                         AS reports
                FROM good g LEFT JOIN apps a ON a.pkg = g.pkg
                GROUP BY g.pkg ORDER BY g.pkg
            """).fetchall()
        return {"apps": [{
            "pkg": r["pkg"], "label": r["label"] or "", "reports": r["reports"],
            "added_at": (r["first_seen"] or r["marked"]) + "Z",
            "good_at": r["marked"] + "Z",
        } for r in rows]}

    def mark_good(self, items, client):
        """{"pkg", "good": true} marks an app good; "good": false puts it
        back on the bad list (clearing every good mark, not just this
        browser's)."""
        day_ago = datetime.fromtimestamp(time.time() - 86400, timezone.utc) \
            .strftime("%Y-%m-%d %H:%M:%S")
        now = _now()
        accepted = 0
        with self.lock, self.conn:
            n = self.conn.execute(
                "SELECT COUNT(*) FROM good WHERE client=? AND at>?",
                (client, day_ago)).fetchone()[0]
            for it in items:
                pkg = str(it.get("pkg") or "")
                if not PKG_RE.match(pkg) or len(pkg) > 200:
                    continue
                if it.get("good") is False:
                    cur = self.conn.execute("DELETE FROM good WHERE pkg=?",
                                            (pkg,))
                else:
                    if n >= MAX_PER_CLIENT_DAY:
                        continue
                    cur = self.conn.execute(
                        "INSERT OR IGNORE INTO good (pkg,client,label,at) "
                        "VALUES (?,?,?,?)",
                        (pkg, client, str(it.get("label") or "")[:120], now))
                    n += cur.rowcount
                accepted += 1 if cur.rowcount else 0
        return accepted

    def track(self, event, client, phone=""):
        """Count one use of the site. Returns False if it was dropped."""
        if event not in USAGE_EVENTS:
            return False
        if not PHONE_RE.match(phone):
            phone = ""
        day_ago = datetime.fromtimestamp(time.time() - 86400, timezone.utc) \
            .strftime("%Y-%m-%d %H:%M:%S")
        with self.lock, self.conn:
            n = self.conn.execute(
                "SELECT COUNT(*) FROM usage WHERE client=? AND at>?",
                (client, day_ago)).fetchone()[0]
            if n >= MAX_USAGE_PER_CLIENT_DAY:
                return False
            self.conn.execute("INSERT INTO usage (event,client,phone,at) "
                              "VALUES (?,?,?,?)", (event, client, phone, _now()))
        return True

    def stats(self, day_start=None):
        """Totals for the sorter's counter. Phones are only known from
        2026-10-22 on, when the page started sending a phone id; visits
        from 2026-10-21. `day_start` is the viewer's local midnight in UTC
        ("YYYY-MM-DD HH:MM:SS"), for the "today" figure."""
        with self.lock:
            q = lambda sql, *a: self.conn.execute(sql, a).fetchone()[0]
            return {
                "visits": q("SELECT COUNT(*) FROM usage WHERE event='visit'"),
                "visitors": q("SELECT COUNT(DISTINCT client) FROM usage "
                              "WHERE event='visit'"),
                "visits_today": q("SELECT COUNT(*) FROM usage WHERE "
                                  "event='visit' AND at>=?", day_start)
                                if day_start else None,
                "visits_since": (q("SELECT MIN(at) FROM usage WHERE "
                                   "event='visit'") or _now())[:10],
                "phones": q("SELECT COUNT(DISTINCT phone) FROM usage "
                            "WHERE phone!='' AND event='connect'"),
                "phones_cleaned": q("SELECT COUNT(DISTINCT phone) FROM usage "
                                    "WHERE phone!='' AND event='remove'"),
                "removals": q("SELECT COUNT(*) FROM reports"),
                "since": (q("SELECT MIN(at) FROM usage WHERE phone!=''")
                          or _now())[:10],
            }

    def usage(self, days=7, tz=timezone.utc):
        """Per-day totals for the last `days` days, newest first, with days
        cut at midnight in `tz`. Each event: [times, different browsers]."""
        start = (datetime.now(tz) - timedelta(days=days - 1)).replace(
            hour=0, minute=0, second=0, microsecond=0)
        since = start.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
        with self.lock:
            rows = self.conn.execute(
                "SELECT event, client, at FROM usage WHERE at>=?",
                (since,)).fetchall()
            added = self.conn.execute(
                "SELECT first_seen FROM apps WHERE first_seen>=?",
                (since,)).fetchall()
        out = {}
        local = lambda at: datetime.strptime(at, "%Y-%m-%d %H:%M:%S") \
            .replace(tzinfo=timezone.utc).astimezone(tz).strftime("%Y-%m-%d")
        for r in rows:
            d = out.setdefault(local(r["at"]), {})
            d.setdefault(r["event"], []).append(r["client"])
        for r in added:
            out.setdefault(local(r["first_seen"]), {}) \
                .setdefault("new_apps", []).append(None)
        return {day: {ev: [len(cs), len(set(cs) - {None})]
                      for ev, cs in evs.items()}
                for day, evs in sorted(out.items(), reverse=True)}


# ------------------------------------------------------------ threat scan

INTEL_MAX_AGE = 24 * 3600          # refetch the indicator feeds once a day
INTEL_RETRY = 3600                 # after a failed fetch, try again in an hour
SNAPSHOT = HERE / "threat-iocs.snapshot.json"
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
VT_GAP = 16                        # free VirusTotal key: 4 lookups a minute
VT_CACHE_DAYS = 7
MAX_VT_PER_CLIENT_DAY = 100


class Intel:
    """The compiled stalkerware/spyware indicators. Served from a cache file
    in the data folder, refreshed in the background once a day; if every
    fetch has failed since install, the snapshot bundled with the code."""

    def __init__(self, data, fetcher=None, snapshot=SNAPSHOT):
        self.path = data / "threat-iocs.json"
        self.snapshot = snapshot
        self.fetcher = fetcher
        self.lock = threading.Lock()
        self.body = None          # gzip of the JSON, ready to send
        self.raw = None
        self.meta = {}
        self.next_try = 0
        self._load()

    def _set(self, raw, origin):
        doc = json.loads(raw)
        with self.lock:
            self.raw = raw
            self.body = gzip.compress(raw, 6)
            self.meta = {"built": doc.get("built"), "origin": origin}

    def _load(self):
        for path, origin in ((self.path, "cache"), (self.snapshot, "snapshot")):
            try:
                self._set(path.read_bytes(), origin)
                return
            except (OSError, ValueError):
                continue

    def age(self):
        try:
            return time.time() - self.path.stat().st_mtime
        except OSError:
            return float("inf")

    def refresh(self):
        """Fetch and compile now. Keeps the old copy if anything fails."""
        self.next_try = time.time() + INTEL_RETRY
        try:
            doc = threatintel.build(self.fetcher or threatintel.fetch)
        except Exception as e:
            print(f"threat indicators: refresh failed: {e}", flush=True)
            return False
        raw = json.dumps(doc, separators=(",", ":")).encode()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_bytes(raw)
        tmp.replace(self.path)
        self._set(raw, "live")
        print(f"threat indicators: {threatintel.summary(doc)}", flush=True)
        return True

    def maybe_refresh(self):
        """Kick off a background refresh if the cache is stale."""
        if self.age() < INTEL_MAX_AGE or time.time() < self.next_try:
            return
        self.next_try = time.time() + INTEL_RETRY
        threading.Thread(target=self.refresh, daemon=True).start()


class VirusTotal:
    """Hash lookups for sideloaded APKs, through the server so the API key
    never reaches a browser. Only a SHA-256 is ever sent -- never the APK.
    Results are cached for a week; upstream calls are spaced for the free
    tier (4 a minute)."""

    def __init__(self, store, key=None, opener=None):
        self.store = store
        if key is None:
            key = os.environ.get("VT_API_KEY", "")
            if not key:   # or a file in the data folder, so redeploys keep it
                try:
                    key = (DATA / "vt-api-key").read_text().strip()
                except OSError:
                    key = ""
        self.key = key
        self.opener = opener or urllib.request.urlopen
        self.lock = threading.Lock()
        self.last = 0.0
        with store.lock, store.conn:
            store.conn.executescript("""
                CREATE TABLE IF NOT EXISTS vt (
                    sha256 TEXT PRIMARY KEY, result TEXT NOT NULL,
                    at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS vt_use (
                    client TEXT NOT NULL, at TEXT NOT NULL);
            """)

    def lookup(self, sha256, client):
        if not self.key:
            return {"enabled": False}
        week_ago = datetime.fromtimestamp(
            time.time() - VT_CACHE_DAYS * 86400, timezone.utc) \
            .strftime("%Y-%m-%d %H:%M:%S")
        day_ago = datetime.fromtimestamp(time.time() - 86400, timezone.utc) \
            .strftime("%Y-%m-%d %H:%M:%S")
        st = self.store
        with st.lock:
            row = st.conn.execute("SELECT result FROM vt WHERE sha256=? AND "
                                  "at>?", (sha256, week_ago)).fetchone()
            if row:
                return {"enabled": True, **json.loads(row[0]), "cached": True}
            used = st.conn.execute("SELECT COUNT(*) FROM vt_use WHERE "
                                   "client=? AND at>?",
                                   (client, day_ago)).fetchone()[0]
        if used >= MAX_VT_PER_CLIENT_DAY:
            return {"enabled": True, "status": "limit"}
        with self.lock:
            wait = self.last + VT_GAP - time.time()
            if wait > 0:
                return {"enabled": True, "status": "wait",
                        "retry_after": int(wait) + 1}
            self.last = time.time()
        req = urllib.request.Request(
            f"https://www.virustotal.com/api/v3/files/{sha256}",
            headers={"x-apikey": self.key, "User-Agent": threatintel.UA})
        try:
            with self.opener(req, timeout=20) as r:
                doc = json.loads(r.read())
            a = doc.get("data", {}).get("attributes", {})
            stats = a.get("last_analysis_stats", {})
            names = sorted({v.get("result") for v in
                            a.get("last_analysis_results", {}).values()
                            if v.get("category") == "malicious"
                            and v.get("result")})[:8]
            res = {"status": "found",
                   "malicious": int(stats.get("malicious", 0)),
                   "suspicious": int(stats.get("suspicious", 0)),
                   "engines": sum(int(v) for v in stats.values()
                                  if isinstance(v, int)),
                   "names": names,
                   "label": (a.get("popular_threat_classification") or {})
                   .get("suggested_threat_label", "")}
        except urllib.error.HTTPError as e:
            if e.code == 404:
                res = {"status": "unknown"}
            elif e.code == 429:
                with self.lock:
                    self.last = time.time() + 60
                return {"enabled": True, "status": "wait", "retry_after": 60}
            else:
                return {"enabled": True, "status": "error",
                        "error": f"VirusTotal said {e.code}"}
        except Exception as e:
            return {"enabled": True, "status": "error", "error": str(e)[:120]}
        with st.lock, st.conn:
            st.conn.execute("INSERT OR REPLACE INTO vt (sha256,result,at) "
                            "VALUES (?,?,?)", (sha256, json.dumps(res), _now()))
            st.conn.execute("INSERT INTO vt_use (client,at) VALUES (?,?)",
                            (client, _now()))
        return {"enabled": True, **res}


class Relay:
    """Mailboxes for the data-transfer page (/data) and the phone it hands
    things to. The PC page and the iPhone's Safari use them to set up a
    direct Wi-Fi (WebRTC) link, and as a slow fallback path for the data
    itself when that link can't be made.

    Everything posted here is already encrypted in the browser with a key
    that only travels in the QR code's #fragment, which browsers never send
    to a server. This only ever sees opaque blobs, keeps them in memory, and
    forgets a room 30 minutes after its last use.

    Rooms have two sides, "a" (the PC) and "b" (the phone); each side reads
    its own box and posts to the other's.
    """

    ROOM_RE = re.compile(r"^[A-Za-z0-9_-]{22}$")
    MAX_ROOMS = 200
    MAX_MSG = 1024 * 1024          # one message (a relayed chunk is ~700 KB)
    MAX_QUEUED = 8 * 1024 * 1024   # waiting in one box; the sender backs off
    MAX_TOTAL = 192 * 1024 * 1024  # waiting across every room (memory guard)
    IDLE = 30 * 60
    NEW_PER_IP_HOUR = 60

    def __init__(self):
        self.rooms = {}            # id -> {"a": [..], "b": [..], "bytes": {..}, "seen": t}
        self.cv = threading.Condition()
        self.made = {}             # ip -> [timestamps]
        self.total = 0

    def _sweep(self, now):
        for rid in [r for r, v in self.rooms.items() if now - v["seen"] > self.IDLE]:
            self._drop(rid)

    def _drop(self, rid):
        room = self.rooms.pop(rid, None)
        if room:
            self.total -= room["bytes"]["a"] + room["bytes"]["b"]

    def create(self, ip):
        import secrets
        now = time.time()
        with self.cv:
            self._sweep(now)
            recent = [t for t in self.made.get(ip, []) if now - t < 3600]
            if len(recent) >= self.NEW_PER_IP_HOUR or len(self.rooms) >= self.MAX_ROOMS:
                return None
            self.made[ip] = recent + [now]
            if len(self.made) > 5000:
                self.made.clear()
            rid = secrets.token_urlsafe(16)
            self.rooms[rid] = {"a": [], "b": [], "bytes": {"a": 0, "b": 0},
                               "seen": now}
            return rid

    def post(self, rid, to, msg):
        """False if the room is gone; None if the box is full (try later)."""
        with self.cv:
            room = self.rooms.get(rid)
            if room is None:
                return False
            if (room["bytes"][to] + len(msg) > self.MAX_QUEUED
                    or self.total + len(msg) > self.MAX_TOTAL):
                return None
            room[to].append(msg)
            room["bytes"][to] += len(msg)
            self.total += len(msg)
            room["seen"] = time.time()
            self.cv.notify_all()
            return True

    def take(self, rid, me, wait):
        """Everything waiting for `me`, waiting up to `wait` s for something."""
        end = time.time() + wait
        with self.cv:
            while True:
                room = self.rooms.get(rid)
                if room is None:
                    return None
                room["seen"] = time.time()
                if room[me]:
                    out, room[me] = room[me], []
                    self.total -= room["bytes"][me]
                    room["bytes"][me] = 0
                    self.cv.notify_all()
                    return out
                left = end - time.time()
                if left <= 0:
                    return []
                self.cv.wait(left)

    def close(self, rid):
        with self.cv:
            self._drop(rid)
            self.cv.notify_all()


class Handler(SimpleHTTPRequestHandler):
    store = None
    intel = None
    vt = None
    relay = None

    def __init__(self, *a, **k):
        super().__init__(*a, directory=str(STATIC), **k)

    def log_message(self, fmt, *args):
        if os.environ.get("ADBUST_QUIET") != "1":
            super().log_message(fmt, *args)

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        # The page must be allowed to use WebUSB, and nothing else.
        self.send_header("Permissions-Policy", "usb=(self)")
        if self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-store")
            self.send_header("Access-Control-Allow-Origin", "*")
        elif self.path.split("?", 1)[0].endswith((".js", ".css", ".html", "/")):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def _json(self, obj, status=HTTPStatus.OK):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _ip(self):
        return (self.headers.get("CF-Connecting-IP")
                or self.client_address[0])[:64]

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path in ("/api/badapps", "/badapps.json"):
            return self._json(self.store.badapps())
        if path == "/api/stats":
            m = re.search(r"[?&]today=(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)Z",
                          self.path)
            return self._json(self.store.stats(
                m.group(1).replace("T", " ") if m else None))
        if path == "/api/goodapps":
            return self._json(self.store.goodapps())
        if path == "/api/health":
            return self._json({"ok": True})
        if path == "/api/threat/iocs":
            return self._iocs()
        if path == "/api/threat/vt":
            q = dict(re.findall(r"[?&](sha256|client)=([^&]*)", self.path))
            sha = q.get("sha256", "").lower()
            client = q.get("client", "")
            if not SHA256_RE.match(sha) or not CLIENT_RE.match(client):
                return self._json({"error": "bad request"},
                                  HTTPStatus.BAD_REQUEST)
            return self._json(self.vt.lookup(sha, client))
        # The tools' pages, at clean addresses (the home page is index.html).
        page = PAGES.get(path.lower().rstrip("/"))
        if page:
            if path != path.lower().rstrip("/"):
                return self._redirect(path.lower().rstrip("/") +
                                      (self.path[len(path):] or ""))
            return self._page(page)
        if path in ("/", "/index.html") + tuple(PAGES.values()):
            return self._page("/index.html" if path == "/" else path)
        m = re.match(r"^/api/xfer/([A-Za-z0-9_-]{22})/(a|b)$", path)
        if m:
            w = re.search(r"[?&]wait=(\d+)", self.path)
            got = self.relay.take(m.group(1), m.group(2),
                                  min(int(w.group(1)) if w else 0, 25))
            if got is None:
                return self._json({"error": "gone"}, HTTPStatus.GONE)
            return self._json({"msgs": got})
        # Old address of the Security check.
        if path.lower() in ("/protection", "/protection/"):
            return self._redirect("/security")
        return super().do_GET()

    def _iocs(self):
        self.intel.maybe_refresh()
        with self.intel.lock:
            body, raw, meta = self.intel.body, self.intel.raw, self.intel.meta
        if body is None:
            return self._json({"error": "no indicators yet"},
                              HTTPStatus.SERVICE_UNAVAILABLE)
        gz = "gzip" in (self.headers.get("Accept-Encoding") or "")
        data = body if gz else raw
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "application/json")
        if gz:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Indicators-Origin", meta.get("origin", ""))
        self.end_headers()
        self.wfile.write(data)

    def _page(self, name, head=False):
        """An HTML page, with each script and stylesheet address carrying a
        fingerprint of its content (app.js?v=1a2b3c4d). Cloudflare tells
        browsers to keep .js/.css for hours whatever we say, so a new address
        is the only way an update reaches them straight away."""
        body = versioned(STATIC / name.lstrip("/"))
        if body is None:
            return self._json({"error": "not found"}, HTTPStatus.NOT_FOUND)
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        if not head:
            self.wfile.write(body)

    def do_HEAD(self):
        path = self.path.split("?", 1)[0]
        page = PAGES.get(path.lower().rstrip("/"))
        if page or path == "/":
            return self._page(page or "/index.html", head=True)
        return super().do_HEAD()

    def _redirect(self, where):
        self.send_response(HTTPStatus.MOVED_PERMANENTLY)
        self.send_header("Location", where)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _xfer_post(self, path):
        if path == "/api/xfer":
            rid = self.relay.create(self._ip())
            if not rid:
                return self._json({"error": "busy"},
                                  HTTPStatus.TOO_MANY_REQUESTS)
            return self._json({"room": rid})
        m = re.match(r"^/api/xfer/([A-Za-z0-9_-]{22})/(a|b)(/close)?$", path)
        if not m:
            return self._json({"error": "not found"}, HTTPStatus.NOT_FOUND)
        if m.group(3):
            self.relay.close(m.group(1))
            return self._json({"ok": True})
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0 or n > Relay.MAX_MSG:
            return self._json({"error": "bad length"}, HTTPStatus.BAD_REQUEST)
        msg = self.rfile.read(n).decode("ascii", "replace")
        if not re.fullmatch(r"[A-Za-z0-9+/=_.-]+", msg):
            return self._json({"error": "bad body"}, HTTPStatus.BAD_REQUEST)
        ok = self.relay.post(m.group(1), m.group(2), msg)
        if ok is False:
            return self._json({"error": "gone"}, HTTPStatus.GONE)
        if ok is None:
            return self._json({"error": "full"}, HTTPStatus.TOO_MANY_REQUESTS)
        return self._json({"ok": True})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if path == "/api/usage":
            return self._usage()
        if path.startswith("/api/xfer"):
            return self._xfer_post(path)
        if path not in ("/api/removed", "/api/good"):
            return self._json({"error": "not found"}, HTTPStatus.NOT_FOUND)
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if n <= 0 or n > MAX_BODY:
                raise ValueError("bad length")
            doc = json.loads(self.rfile.read(n))
            client = str(doc.get("client") or "")
            items = doc.get("apps")
            if not CLIENT_RE.match(client) or not isinstance(items, list):
                raise ValueError("bad body")
        except (ValueError, json.JSONDecodeError):
            return self._json({"error": "bad request"},
                              HTTPStatus.BAD_REQUEST)
        items = [i for i in items[:100] if isinstance(i, dict)]
        if path == "/api/good":
            return self._json({"accepted": self.store.mark_good(items, client)})
        accepted = self.store.report(items, client, self._ip())
        return self._json({"accepted": accepted})

    def _usage(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if n <= 0 or n > 1024:
                raise ValueError("bad length")
            doc = json.loads(self.rfile.read(n))
            client = str(doc.get("client") or "")
            if not CLIENT_RE.match(client):
                raise ValueError("bad body")
        except (ValueError, json.JSONDecodeError, AttributeError):
            return self._json({"error": "bad request"},
                              HTTPStatus.BAD_REQUEST)
        return self._json({"ok": self.store.track(
            str(doc.get("event")), client, str(doc.get("phone") or ""))})


def print_usage(days):
    """`server.py --usage [days]`: the usage table, days in Sydney time.
    Run it on the host as the apps user — the image has no tz database:
      sudo -u apps ADBUST_DATA=/mnt/Pool1-MAIN/apps/adbust-web/data \\
        python3 /mnt/Pool1-MAIN/apps/adbust-web/src/server.py --usage"""
    try:
        from zoneinfo import ZoneInfo
        tz = ZoneInfo(os.environ.get("ADBUST_TZ", "Australia/Sydney"))
    except Exception:
        tz = timezone.utc
    rep = Store(DATA / "adbust-web.db").usage(days, tz)
    cols = USAGE_EVENTS + ("new_apps",)
    print(f"{'day':<12}" + "".join(f"{c:>14}" for c in cols)
          + f"   (times/browsers, {tz})")
    for day, evs in rep.items():
        cells = ["%d/%d" % tuple(evs[c]) if c in evs else "-"
                 for c in USAGE_EVENTS]
        cells.append(str(evs["new_apps"][0]) if "new_apps" in evs else "-")
        print(f"{day:<12}" + "".join(f"{c:>14}" for c in cells))


def main():
    if sys.argv[1:2] == ["--usage"]:
        return print_usage(int(sys.argv[2]) if sys.argv[2:] else 7)
    Handler.store = Store(DATA / "adbust-web.db")
    Handler.intel = Intel(DATA)
    Handler.intel.maybe_refresh()
    Handler.vt = VirusTotal(Handler.store)
    Handler.relay = Relay()
    Handler.extensions_map = {**Handler.extensions_map,
                              ".js": "text/javascript",
                              ".dex": "application/octet-stream"}
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"adbust web on http://localhost:{PORT}  (data: {DATA})", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
