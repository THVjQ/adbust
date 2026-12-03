"""Restore job (firmware flash) with fake tools and a fake firmware source."""

import json
import tempfile
import time
import unittest
from pathlib import Path

import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from soshelper import device, firmware, server


UDID = "00008110000a1b2c3d4e5f60"
IDENT = "iPhone15,2"


class FakeTools:
    def __init__(self, phone):
        self.phone = phone
        self.calls = []
        self.env = {}

    def kill(self):
        self.phone["killed"] = True

    def run(self, tool, args, timeout=60, on_line=None):
        self.calls.append((tool, list(args)))
        a = list(args)
        udid = a[a.index("--udid") + 1] if "--udid" in a else None
        if a[:2] == ["restore", "restore"]:
            self.phone["restored_erase"] = "--erase" in a
            self.phone["restored_ipsw"] = a[-1]
            if on_line:
                for pct in (10, 55, 100):
                    on_line(f"Progress: {pct}%")
            return 0, "Restore succeeded", ""
        if a[:2] == ["usbmux", "list"]:
            return 0, json.dumps([{"UniqueDeviceID": UDID, "DeviceName": self.phone["name"],
                                   "ProductType": IDENT, "ProductVersion": self.phone["ios"]}]), ""
        if a[:2] == ["lockdown", "info"]:
            return 0, json.dumps({"DeviceName": self.phone["name"], "ProductType": IDENT,
                                  "ProductVersion": self.phone["ios"],
                                  "ActivationState": self.phone.get("activation", "Activated")}), ""
        if a[:2] == ["restore", "enter-recovery"]:
            self.phone["recovery"] = True
            return 0, "", ""
        return 1, "", f"unexpected {a}"


def make(phone, firmwares, seed=False):
    tools = FakeTools(phone)
    root = Path(tempfile.mkdtemp())
    h = server.Helper(root, device_factory=lambda t=None: device.Device(tools))
    cat = firmware.Catalog(fetch_json=lambda url: {"firmwares": firmwares})
    cache = firmware.Cache(root / "ipsw")
    h.restore = _TestRestore(h, cat, cache)
    if seed:
        fw = cat.pick(IDENT)
        cache.path(fw).write_bytes(b"i" * fw.size)       # pretend it's already downloaded
    return h, tools, cache


class _TestRestore(server.RestoreJobs):
    """RestoreJobs whose cache downloads from a fake source, never the network."""
    def __init__(self, h, cat, cache):
        self.downloads = []
        super().__init__(h, catalog=cat, cache=cache)

    def _run(self, job, udid, mode):
        orig = self.cache.download

        def fake_download(fw, on_progress=None, **k):
            self.downloads.append(fw.as_dict()["name"])
            return orig(fw, on_progress=on_progress,
                        open_url=lambda u: _Bytes(b"i" * fw.size))
        self.cache.download = fake_download
        super()._run(job, udid, mode)


class _Bytes:
    def __init__(self, b):
        import io
        self._b = io.BytesIO(b)
        self.headers = {"Content-Length": str(len(b))}

    def read(self, n=-1):
        return self._b.read(n)

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def wait(job, timeout=5):
    t = time.time()
    while job.state == "running" and time.time() - t < timeout:
        time.sleep(0.01)
    return job


FW = [{"version": "18.2", "buildid": "22C150", "url": "http://apple/x.ipsw",
       "filesize": 64, "signed": True},
      {"version": "18.3", "buildid": "22D5", "url": "u", "filesize": 70, "signed": False}]


class Restore(unittest.TestCase):
    def test_erase_downloads_and_flashes(self):
        phone = {"name": "iPhone", "ios": "18.1"}
        h, tools, cache = make(phone, FW)
        job = wait(h.restore.start({"udid": UDID, "mode": "erase"}))
        self.assertEqual(job.state, "done", job.message)
        self.assertTrue(phone["recovery"])                       # went to recovery over USB
        self.assertTrue(phone["restored_erase"])                 # erased
        self.assertTrue(phone["restored_ipsw"].endswith("iPhone15,2_22C150.ipsw"))
        self.assertEqual(h.restore.downloads, ["iPhone15,2_22C150.ipsw"])
        self.assertEqual(job.result["firmware"]["version"], "18.2")   # the signed build
        self.assertIn("Activation Lock", job.result["next"])
        self.assertTrue(cache.have(cache_fw()))                  # cached for next time

    def test_update_keeps_data_and_reuses_cache(self):
        phone = {"name": "iPhone", "ios": "18.2"}
        h, tools, cache = make(phone, FW, seed=True)              # already cached
        job = wait(h.restore.start({"udid": UDID, "mode": "update"}))
        self.assertEqual(job.state, "done", job.message)
        self.assertFalse(phone["restored_erase"])                # update = keep data
        self.assertEqual(h.restore.downloads, [])                # used the cache
        self.assertNotIn("Activation Lock", job.result["next"])

    def test_bad_mode_refused(self):
        h, _, _ = make({"name": "x", "ios": "18.1"}, FW)
        with self.assertRaises(device.DeviceError):
            h.restore.start({"udid": UDID, "mode": "wipe-please"})

    def test_firmware_preview(self):
        h, _, _ = make({"name": "x", "ios": "18.1"}, FW)
        d = h.restore.firmware_for({"udid": UDID})
        self.assertEqual((d["version"], d["cached"]), ("18.2", False))
        self.assertEqual(d["device"]["model"], IDENT)


def cache_fw():
    return firmware.Firmware(IDENT, {"version": "18.2", "buildid": "22C150",
                                     "url": "u", "filesize": 64, "signed": True})


if __name__ == "__main__":
    unittest.main()
