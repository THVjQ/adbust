"""Firmware catalogue + on-PC cache (no network, no device)."""

import io
import os
import tempfile
import time
import unittest
from pathlib import Path

import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from soshelper import firmware as fw


DEVICE = "iPhone15,2"


def catalog(firmwares):
    return fw.Catalog(fetch_json=lambda url: {"firmwares": firmwares})


class Catalog(unittest.TestCase):
    def test_pick_newest_signed(self):
        c = catalog([
            {"version": "18.2", "buildid": "22C150", "url": "u2", "filesize": 8, "signed": True},
            {"version": "18.3", "buildid": "22D60", "url": "u3", "filesize": 9, "signed": False},
            {"version": "18.1", "buildid": "22B83", "url": "u1", "filesize": 7, "signed": True},
        ])
        got = c.pick(DEVICE, current_version="18.0")
        self.assertEqual((got.version, got.build, got.url), ("18.2", "22C150", "u2"))
        self.assertEqual(got.as_dict()["name"], "iPhone15,2_22C150.ipsw")

    def test_nothing_signed(self):
        with self.assertRaises(LookupError):
            catalog([{"version": "18.2", "buildid": "x", "signed": False}]).pick(DEVICE)

    def test_no_downgrade(self):
        c = catalog([{"version": "18.1", "buildid": "b", "url": "u", "filesize": 1, "signed": True}])
        with self.assertRaises(LookupError):
            c.pick(DEVICE, current_version="18.2")


class Cache(unittest.TestCase):
    def setUp(self):
        self.d = Path(tempfile.mkdtemp())
        self.clock = [1_700_000_000.0]
        self.c = fw.Cache(self.d, now=lambda: self.clock[0])
        self.fw = fw.Firmware(DEVICE, {"version": "18.2", "buildid": "22C150",
                                       "url": "http://apple/ipsw", "filesize": 12, "signed": True})

    def test_download_then_cached(self):
        seen = []
        got = self.c.download(self.fw, on_progress=lambda n, t: seen.append((n, t)),
                              open_url=lambda u: _Resp(b"x" * 12), chunk=5)
        self.assertEqual(got.read_bytes(), b"x" * 12)
        self.assertEqual(seen[-1], (12, 12))
        self.assertFalse(list(self.d.glob("*.part")))
        # Second time: served from cache, Apple not touched.
        again = self.c.download(self.fw, open_url=lambda u: self.fail("downloaded twice"))
        self.assertEqual(again, got)

    def test_bad_size_is_discarded(self):
        with self.assertRaises(IOError):
            self.c.download(self.fw, open_url=lambda u: _Resp(b"short"))
        self.assertIsNone(self.c.have(self.fw))
        self.assertFalse(list(self.d.glob("*.part")))

    def test_sweep_keeps_recent_drops_old(self):
        self.c.download(self.fw, open_url=lambda u: _Resp(b"x" * 12))
        old = fw.Firmware("iPhone12,1", {"version": "17.7", "buildid": "ZZ", "url": "u",
                                         "filesize": 3, "signed": True})
        self.c.download(old, open_url=lambda u: _Resp(b"yyy"))
        # 100 days pass, then the recent one is used again today.
        self.clock[0] += 100 * 86400
        self.assertIsNotNone(self.c.have(self.fw))         # bumps its mtime
        removed = self.c.sweep(max_age_days=90)
        self.assertEqual(removed, ["iPhone12,1_ZZ.ipsw"])
        self.assertIsNotNone(self.c.have(self.fw))
        self.assertEqual([u["name"] for u in self.c.usage()], ["iPhone15,2_22C150.ipsw"])


class _Resp:
    """Minimal stand-in for a urlopen response."""
    def __init__(self, data):
        self._b = io.BytesIO(data)
        self.headers = {"Content-Length": str(len(data))}

    def read(self, n=-1):
        return self._b.read(n)

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


if __name__ == "__main__":
    unittest.main()
