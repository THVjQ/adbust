"""Finding and caching iOS firmware (IPSW) for the restore tool.

Apple will only install firmware it is still *signing*, which is normally the
current iOS build (and briefly the previous one during a changeover). So the
only question for a given iPhone is "what's the current signed IPSW, and where
is it", answered by api.ipsw.me. The file itself (7-9 GB) is downloaded straight
from Apple's own servers to the bench PC and kept in a local cache, so the same
model doesn't download twice on that bench. Anything unused for 3 months is
swept, so the cache never clogs.

Nothing here talks to an iPhone or erases anything; it only resolves and caches
files. `fetch_json` / `open_url` are injected so the tests run without network.
"""

import json
import os
import time
import urllib.request
from pathlib import Path

API = "https://api.ipsw.me/v4/device/{identifier}?type=ipsw"
MAX_AGE_DAYS = 90
UA = {"User-Agent": "adbust-ios-helper"}


def version_tuple(v):
    out = []
    for part in str(v or "").split("."):
        try:
            out.append(int(part))
        except ValueError:
            out.append(0)
    return tuple(out) or (0,)


def _default_fetch_json(url, timeout=20):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def _default_open_url(url, timeout=60):
    return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout)


class Firmware:
    """One IPSW: {identifier, version, build, url, size, signed}."""

    def __init__(self, identifier, d):
        self.identifier = identifier
        self.version = d.get("version", "")
        self.build = d.get("buildid", "")
        self.url = d.get("url", "")
        self.size = int(d.get("filesize") or 0)
        self.signed = bool(d.get("signed"))

    def as_dict(self):
        return {"identifier": self.identifier, "version": self.version, "build": self.build,
                "url": self.url, "size": self.size, "signed": self.signed,
                "name": f"{self.identifier}_{self.build}.ipsw"}


class Catalog:
    def __init__(self, fetch_json=None):
        self.fetch_json = fetch_json or _default_fetch_json

    def firmwares(self, identifier):
        """All firmwares api.ipsw.me lists for a device, newest first."""
        doc = self.fetch_json(API.format(identifier=identifier))
        fws = [Firmware(identifier, f) for f in (doc.get("firmwares") or [])]
        fws.sort(key=lambda f: version_tuple(f.version), reverse=True)
        return fws

    def signed(self, identifier):
        return [f for f in self.firmwares(identifier) if f.signed]

    def pick(self, identifier, current_version=None):
        """The firmware to restore this iPhone with: the newest signed build.

        Apple only installs signed builds and never older than what's on the
        phone, so the newest signed one is the right choice for both an update
        (keep data) and an erase. Raises if nothing is signed (rare: between
        signing windows) so the caller can tell the tech plainly.
        """
        s = self.signed(identifier)
        if not s:
            raise LookupError(f"Apple isn't signing any firmware for {identifier} right now; "
                              "try again later or update through the phone.")
        newest = s[0]
        # Never offer a downgrade (it would fail to install anyway).
        if current_version and version_tuple(newest.version) < version_tuple(current_version):
            raise LookupError(f"The newest firmware Apple will install ({newest.version}) is older "
                              f"than what's on the phone ({current_version}).")
        return newest


class Cache:
    """IPSWs kept on the bench PC. A file's last-used time is its mtime, bumped
    whenever it's handed out, so `sweep` keeps busy models and drops stale ones."""

    def __init__(self, directory, now=time.time):
        self.dir = Path(directory)
        self.dir.mkdir(parents=True, exist_ok=True)
        self.now = now

    def path(self, fw):
        return self.dir / (fw.name if isinstance(fw, str) else fw.as_dict()["name"])

    def have(self, fw):
        """The cached file if it's present and the right size, else None."""
        p = self.path(fw)
        size = fw if isinstance(fw, str) else fw.size
        if p.is_file() and (not size or p.stat().st_size == size):
            os.utime(p, (self.now(), self.now()))      # mark it used today
            return p
        return None

    def sweep(self, max_age_days=MAX_AGE_DAYS):
        """Delete IPSWs not used for `max_age_days`. Returns the names removed."""
        cutoff = self.now() - max_age_days * 86400
        removed = []
        for p in self.dir.glob("*.ipsw"):
            try:
                if p.stat().st_mtime < cutoff:
                    p.unlink()
                    removed.append(p.name)
            except OSError:
                pass
        for part in self.dir.glob("*.part"):           # abandoned downloads
            try:
                if part.stat().st_mtime < self.now() - 86400:
                    part.unlink()
            except OSError:
                pass
        return removed

    def usage(self):
        """What's cached: [{name, size, used}], for the UI/status."""
        out = []
        for p in sorted(self.dir.glob("*.ipsw")):
            st = p.stat()
            out.append({"name": p.name, "size": st.st_size, "used": int(st.st_mtime)})
        return out

    def download(self, fw, on_progress=None, open_url=None, chunk=1 << 20):
        """Fetch an IPSW from Apple into the cache (skips if already there).
        Writes to a .part file and renames, so a half-finished download is never
        mistaken for a complete one. Returns the final path."""
        have = self.have(fw)
        if have:
            return have
        open_url = open_url or _default_open_url
        dest = self.path(fw)
        part = dest.with_suffix(".part")
        got = 0
        with open_url(fw.url) as r, open(part, "wb") as f:
            total = fw.size or int(r.headers.get("Content-Length") or 0)
            while True:
                buf = r.read(chunk)
                if not buf:
                    break
                f.write(buf)
                got += len(buf)
                if on_progress:
                    on_progress(got, total)
        if fw.size and got != fw.size:
            part.unlink(missing_ok=True)
            raise IOError(f"download was {got} bytes, expected {fw.size}")
        part.replace(dest)
        os.utime(dest, (self.now(), self.now()))
        return dest
