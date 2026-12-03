"""Data transfer, server side: the unlisted /data page and the encrypted
relay mailboxes the PC and the phone use to find each other."""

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


class Relay(unittest.TestCase):
    def test_round_trip_and_order(self):
        r = server.Relay()
        rid = r.create("1.1.1.1")
        self.assertTrue(server.Relay.ROOM_RE.match(rid))
        self.assertTrue(r.post(rid, "b", "one"))
        self.assertTrue(r.post(rid, "b", "two"))
        self.assertEqual(r.take(rid, "b", 0), ["one", "two"])
        self.assertEqual(r.take(rid, "b", 0), [])
        self.assertEqual(r.take(rid, "a", 0), [])

    def test_long_poll_wakes_on_post(self):
        r = server.Relay()
        rid = r.create("1.1.1.1")
        got = []
        t = threading.Thread(target=lambda: got.append(r.take(rid, "a", 5)))
        t0 = time.time()
        t.start()
        time.sleep(0.1)
        r.post(rid, "a", "hello")
        t.join()
        self.assertEqual(got, [["hello"]])
        self.assertLess(time.time() - t0, 2)

    def test_full_box_backs_off_and_gone_room(self):
        r = server.Relay()
        r.MAX_QUEUED = 10
        rid = r.create("1.1.1.1")
        self.assertTrue(r.post(rid, "b", "x" * 8))
        self.assertIsNone(r.post(rid, "b", "x" * 8))     # full: try later
        r.take(rid, "b", 0)
        self.assertTrue(r.post(rid, "b", "x" * 8))
        r.close(rid)
        self.assertFalse(r.post(rid, "b", "x"))
        self.assertIsNone(r.take(rid, "b", 0))

    def test_global_memory_cap(self):
        r = server.Relay()
        r.MAX_TOTAL = 20
        a, b = r.create("1.1.1.1"), r.create("1.1.1.1")
        self.assertTrue(r.post(a, "b", "x" * 15))
        self.assertIsNone(r.post(b, "b", "x" * 10))      # over the global cap
        r.take(a, "b", 0)
        self.assertTrue(r.post(b, "b", "x" * 10))
        r.close(b)
        self.assertEqual(r.total, 0)

    def test_idle_rooms_expire_and_creation_is_limited(self):
        r = server.Relay()
        r.NEW_PER_IP_HOUR = 2
        a = r.create("2.2.2.2")
        r.create("2.2.2.2")
        self.assertIsNone(r.create("2.2.2.2"))
        self.assertIsNotNone(r.create("3.3.3.3"))
        r.rooms[a]["seen"] -= r.IDLE + 1
        r._sweep(time.time())
        self.assertNotIn(a, r.rooms)


class Http(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        d = Path(tempfile.mkdtemp())
        server.Handler.store = server.Store(d / "w.db")
        server.Handler.relay = server.Relay()
        cls.srv = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.base = f"http://127.0.0.1:{cls.srv.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def call(self, path, body=None, method=None):
        req = urllib.request.Request(self.base + path, data=body,
                                     method=method or ("POST" if body is not None else "GET"))
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, dict(r.headers), r.read()
        except urllib.error.HTTPError as e:
            return e.code, dict(e.headers), e.read()

    def test_pages(self):
        st, h, body = self.call("/data")
        self.assertEqual(st, 200)
        self.assertIn(b"phone data transfer", body)
        self.assertEqual(h["Cache-Control"], "no-cache")
        st, _, body = self.call("/data?r=abc")
        self.assertIn(b"data.js", body)
        # The home page links all three tools and the iOS helper download.
        _, _, home = self.call("/")
        for link in (b'href="/adware"', b'href="/security"', b'href="/data"',
                     b'href="/restore"', b"SOS-iOS-Helper-Setup.exe"):
            self.assertIn(link, home)
        st, _, body = self.call("/adware")
        self.assertEqual(st, 200)
        self.assertRegex(body, rb'src="app\.js\?v=[0-9a-f]{10}"')   # new address per update
        self.assertRegex(body, rb'href="style\.css\?v=[0-9a-f]{10}"')
        self.assertNotIn(b"ts-open", body)          # the security check moved out
        st, _, body = self.call("/security")
        self.assertEqual(st, 200)
        self.assertIn(b"security.js", body)
        self.assertIn(b'id="ts-table"', body)
        self.assertIn(b'id="ios-quick"', body)
        st, _, body = self.call("/restore")
        self.assertEqual(st, 200)
        self.assertIn(b"restore.js", body)
        self.assertIn(b'data-mode="erase"', body)

    def test_trailing_slash_redirects(self):
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *a, **k):
                return None
        opener = urllib.request.build_opener(NoRedirect)
        try:
            opener.open(self.base + "/data/?r=x")
            self.fail("no redirect")
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 301)
            self.assertEqual(e.headers["Location"], "/data?r=x")
        for old, new in (("/Protection", "/security"), ("/Security/", "/security"), ("/adware/", "/adware")):
            try:
                opener.open(self.base + old)
                self.fail("no redirect for " + old)
            except urllib.error.HTTPError as e:
                self.assertEqual((e.code, e.headers["Location"]), (301, new))

    def test_relay_over_http(self):
        st, _, body = self.call("/api/xfer", b"")
        self.assertEqual(st, 200)
        room = json.loads(body)["room"]
        st, _, _ = self.call(f"/api/xfer/{room}/b", b"c2VhbGVk")
        self.assertEqual(st, 200)
        st, _, body = self.call(f"/api/xfer/{room}/b?wait=1")
        self.assertEqual(json.loads(body), {"msgs": ["c2VhbGVk"]})
        # Only base64 text is accepted, nothing else.
        st, _, _ = self.call(f"/api/xfer/{room}/b", b"<script>")
        self.assertEqual(st, 400)
        st, _, _ = self.call(f"/api/xfer/{room}/c", b"abc")
        self.assertEqual(st, 404)
        self.call(f"/api/xfer/{room}/a/close", b"")
        st, _, _ = self.call(f"/api/xfer/{room}/b?wait=0")
        self.assertEqual(st, 410)
        st, _, _ = self.call("/api/xfer/AAAAAAAAAAAAAAAAAAAAAA/a", b"abc")
        self.assertEqual(st, 410)


if __name__ == "__main__":
    unittest.main()
