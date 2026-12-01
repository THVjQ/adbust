"""Threat scan, server side: compiling the indicator feeds, serving them, and
the VirusTotal hash proxy. No network: every fetch is faked."""

import gzip
import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "web"))
import server  # noqa: E402
import threatintel  # noqa: E402

INDEX = """indicators:
  -
    type: github
    name: Stalkerware Indicators of Compromise
    github:
      owner: AssoEchap
      repo: stalkerware-indicators
      branch: master
      path: generated/stalkerware.stix2

  -
    type: github
    name: NSO Group Pegasus Indicators of Compromise
    github:
      owner: AmnestyTech
      repo: investigations
      branch: master
      path: 2021-07-18_nso/pegasus.stix2

  -
    type: github
    name: Broken Source
    github:
      owner: x
      repo: y
      branch: main
      path: missing.stix2
"""


def bundle(malware, indicators):
    objs, n = [], 0
    for mid, name, desc in malware:
        objs.append({"type": "malware", "id": mid, "name": name,
                     "description": desc})
    for mid, pattern in indicators:
        n += 1
        iid = f"indicator--{n}"
        objs.append({"type": "indicator", "id": iid, "pattern": pattern})
        objs.append({"type": "relationship", "relationship_type": "indicates",
                     "source_ref": iid, "target_ref": mid})
    return {"type": "bundle", "objects": objs}


ECHAP = bundle(
    [("malware--1", "TheTruthSpy", "Stalkerware application"),
     ("malware--2", "Life360", "Watchware application")],
    [("malware--1", "[app:id='com.thetruth']"),
     ("malware--1", "[app:cert.sha1='31a6ececd97cf39bc4126b8745cd94a7c30bf81c']"),
     ("malware--1", "[file:hashes.sha256='ABCDEF" + "0" * 58 + "']"),
     ("malware--1", "[domain-name:value='copy9.com']"),
     ("malware--2", "[app:id='com.life360.android.safetymapd']"),
     # Same package listed under both: the worse kind wins.
     ("malware--2", "[app:id='com.both']"), ("malware--1", "[app:id='com.both']")])
PEGASUS = bundle([("malware--9", "Pegasus", "")],
                 [("malware--9", "[process:name='bh']"),
                  ("malware--9", "[app:id='com.network.android']")])


def fake_fetch(url, timeout=60):
    if url == threatintel.INDEX_URL:
        return INDEX.encode()
    if url.endswith("stalkerware.stix2"):
        return json.dumps(ECHAP).encode()
    if url.endswith("pegasus.stix2"):
        return json.dumps(PEGASUS).encode()
    raise urllib.error.URLError("404")


class Compile(unittest.TestCase):
    def setUp(self):
        self.doc = threatintel.build(fake_fetch)

    def kind(self, table, key):
        return self.doc["families"][self.doc[table][key]]["kind"]

    def test_kinds(self):
        self.assertEqual(self.kind("app", "com.thetruth"), "stalkerware")
        self.assertEqual(self.kind("app", "com.life360.android.safetymapd"),
                         "watchware")
        self.assertEqual(self.kind("app", "com.network.android"), "spyware")
        self.assertEqual(self.kind("app", "com.both"), "stalkerware")

    def test_hashes_normalised(self):
        self.assertIn("31A6ECECD97CF39BC4126B8745CD94A7C30BF81C",
                      self.doc["cert1"])
        self.assertIn("abcdef" + "0" * 58, self.doc["sha256"])

    def test_forensic_only_counted_not_shipped(self):
        src = {s["name"]: s for s in self.doc["sources"]}
        self.assertEqual(src["NSO Group Pegasus Indicators of Compromise"]
                         ["forensic_only"], 1)
        self.assertNotIn("copy9.com", json.dumps(self.doc["app"]))

    def test_one_broken_source_is_recorded_not_fatal(self):
        bad = [s for s in self.doc["sources"] if not s["ok"]]
        self.assertEqual(len(bad), 1)
        self.assertIn("404", bad[0]["error"])

    def test_all_sources_down_raises(self):
        def down(url, timeout=60):
            if url == threatintel.INDEX_URL:
                return INDEX.encode()
            raise urllib.error.URLError("down")
        with self.assertRaises(RuntimeError):
            threatintel.build(down)

    def test_snapshot_is_valid(self):
        snap = json.loads((Path(server.HERE) / "threat-iocs.snapshot.json")
                          .read_text())
        self.assertGreater(len(snap["app"]), 300)
        self.assertGreater(len(snap["cert1"]), 300)
        kinds = {f["kind"] for f in snap["families"]}
        self.assertEqual(kinds, {"stalkerware", "watchware", "spyware"})


class IntelCache(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())

    def test_falls_back_to_snapshot_then_caches_live(self):
        intel = server.Intel(self.dir, fetcher=fake_fetch)
        self.assertEqual(intel.meta["origin"], "snapshot")
        self.assertTrue(intel.refresh())
        self.assertEqual(intel.meta["origin"], "live")
        again = server.Intel(self.dir, fetcher=fake_fetch)
        self.assertEqual(again.meta["origin"], "cache")
        self.assertLess(again.age(), 60)

    def test_failed_refresh_keeps_old_copy(self):
        intel = server.Intel(self.dir, fetcher=fake_fetch)
        intel.refresh()
        before = intel.raw

        def down(url, timeout=60):
            raise urllib.error.URLError("offline")
        intel.fetcher = down
        self.assertFalse(intel.refresh())
        self.assertEqual(intel.raw, before)


class FakeResp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class VirusTotal(unittest.TestCase):
    H = "a" * 64

    def setUp(self):
        self.store = server.Store(Path(tempfile.mkdtemp()) / "w.db")
        self.calls = []

    def vt(self, reply):
        def opener(req, timeout=20):
            self.calls.append(req.full_url)
            if isinstance(reply, Exception):
                raise reply
            return FakeResp(json.dumps(reply).encode())
        v = server.VirusTotal(self.store, key="k", opener=opener)
        return v

    def test_disabled_without_key(self):
        v = server.VirusTotal(self.store, key="")
        self.assertEqual(v.lookup(self.H, "client-aaaa"), {"enabled": False})

    def test_found_is_summarised_and_cached(self):
        v = self.vt({"data": {"attributes": {
            "last_analysis_stats": {"malicious": 12, "suspicious": 1,
                                    "undetected": 50, "harmless": 0},
            "last_analysis_results": {
                "A": {"category": "malicious", "result": "Android.Spy.X"},
                "B": {"category": "undetected", "result": None}},
            "popular_threat_classification": {
                "suggested_threat_label": "spyware.monitor"}}}})
        r = v.lookup(self.H, "client-aaaa")
        self.assertEqual((r["status"], r["malicious"], r["engines"]),
                         ("found", 12, 63))
        self.assertEqual(r["names"], ["Android.Spy.X"])
        r2 = v.lookup(self.H, "client-bbbb")
        self.assertTrue(r2["cached"])
        self.assertEqual(len(self.calls), 1)
        self.assertTrue(self.calls[0].endswith("/files/" + self.H))

    def test_unknown_and_pacing(self):
        v = self.vt(urllib.error.HTTPError("u", 404, "nf", {}, None))
        self.assertEqual(v.lookup(self.H, "client-aaaa")["status"], "unknown")
        r = v.lookup("b" * 64, "client-aaaa")
        self.assertEqual(r["status"], "wait")
        self.assertGreater(r["retry_after"], 0)
        self.assertEqual(len(self.calls), 1)

    def test_rate_limited_upstream(self):
        v = self.vt(urllib.error.HTTPError("u", 429, "slow", {}, None))
        self.assertEqual(v.lookup(self.H, "client-aaaa")["status"], "wait")


class Http(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        d = Path(tempfile.mkdtemp())
        server.Handler.store = server.Store(d / "w.db")
        server.Handler.intel = server.Intel(d, fetcher=fake_fetch)
        server.Handler.intel.next_try = time.time() + 3600  # no live refresh
        server.Handler.vt = server.VirusTotal(server.Handler.store, key="")
        cls.srv = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.base = f"http://127.0.0.1:{cls.srv.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def get(self, path, **headers):
        req = urllib.request.Request(self.base + path, headers=headers)
        with urllib.request.urlopen(req) as r:
            return r.status, dict(r.headers), r.read()

    def test_iocs_gzip_and_plain(self):
        st, h, body = self.get("/api/threat/iocs", **{"Accept-Encoding": "gzip"})
        self.assertEqual(h["Content-Encoding"], "gzip")
        doc = json.loads(gzip.decompress(body))
        self.assertIn("families", doc)
        st, h, body = self.get("/api/threat/iocs")
        self.assertNotIn("Content-Encoding", h)
        self.assertEqual(json.loads(body)["schema"], 1)

    def test_vt_validates(self):
        with self.assertRaises(urllib.error.HTTPError) as e:
            self.get("/api/threat/vt?sha256=nothex&client=client-aaaa")
        self.assertEqual(e.exception.code, 400)
        st, h, body = self.get(f"/api/threat/vt?sha256={'a' * 64}&client=client-aaaa")
        self.assertEqual(json.loads(body), {"enabled": False})

    def test_new_usage_events(self):
        for ev in ("scan", "clean", "ios"):
            self.assertTrue(server.Handler.store.track(ev, "client-zzzz"))


if __name__ == "__main__":
    unittest.main()
