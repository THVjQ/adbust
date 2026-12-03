"""SOS iOS Helper tests. No iPhone and no pymobiledevice3/MVT needed: the
command-line tools are replaced by a fake that answers like they do.

    python -m unittest discover -s ios-helper/tests -v
"""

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

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from soshelper import VERSION, device, scan, server  # noqa: E402

UDID = "00008110-001A2B3C4D5E801E"
ORIGIN = "https://adb.thvjq.com.au"

INFO = {"DeviceName": "Jo's iPhone", "ProductType": "iPhone14,5",
        "ProductVersion": "18.1", "BuildVersion": "22B83",
        "SerialNumber": "F2LXXXX"}
APPS = {
    "com.apple.mobilesafari": {"ApplicationType": "System", "CFBundleDisplayName": "Safari"},
    "net.whatsapp.WhatsApp": {"ApplicationType": "User", "CFBundleDisplayName": "WhatsApp",
                              "SignerIdentity": "Apple iPhone OS Application Signing"},
    "com.newer.store": {"ApplicationType": "User", "CFBundleDisplayName": "Store app",
                        "iTunesMetadata": b"x".hex()},
    "com.corp.portal": {"ApplicationType": "User", "CFBundleDisplayName": "Corp Portal",
                        "SignerIdentity": "iPhone Distribution: Corp Pty Ltd",
                        "ProfileValidated": True},
    "com.side.loaded": {"ApplicationType": "User", "CFBundleDisplayName": "Tracker",
                        "SignerIdentity": "Apple Development: someone@x.com (AB12)",
                        "ProfileValidated": True},
    "com.saurik.Cydia": {"ApplicationType": "System", "CFBundleDisplayName": "Cydia"},
    "com.known.stalker": {"ApplicationType": "User", "CFBundleDisplayName": "Calc",
                          "SignerIdentity": "Apple iPhone OS Application Signing"},
}
PROFILES = {
    "OrderedIdentifiers": ["com.evil.mdm", "com.school.wifi"],
    "ProfileMetadata": {
        "com.evil.mdm": {"PayloadDisplayName": "Device Management",
                         "PayloadOrganization": "Totally Legit",
                         "PayloadRemovalDisallowed": False},
        "com.school.wifi": {"PayloadDisplayName": "School Wi-Fi",
                            "PayloadOrganization": "Springfield High"},
    },
    "ProfileManifest": {"com.evil.mdm": {"Description": "MDM", "IsActive": True}},
}
IOCS = {"families": [{"name": "SpyX", "kind": "stalkerware", "source": "Echap"}],
        "app": {"com.known.stalker": 0}, "profile": {}}


class FakeTools:
    """Answers argv the way pymobiledevice3 / mvt-ios would."""

    def __init__(self, phone):
        self.phone = phone
        self.calls = []
        self.env = {}

    def kill(self):
        self.phone["killed"] = True

    def run(self, tool, args, timeout=60, on_line=None):
        p = self.phone
        self.calls.append((tool, list(args)))
        a = [x for x in args if x not in ("--udid", UDID)]
        if tool == "mvt-ios":
            if a[0] == "download-iocs":
                return 0, "", ""
            if a[0] == "decrypt-backup":
                p["decrypt_pw"] = self.env.get("MVT_IOS_BACKUP_PASSWORD")
                Path(a[a.index("-d") + 1]).mkdir(parents=True)
                return 0, "", ""
            if a[0] == "check-backup":
                out = Path(a[a.index("-o") + 1])
                out.mkdir(parents=True)
                for name, rows in p.get("mvt", {}).items():
                    (out / f"{name}_detected.json").write_text(json.dumps(rows))
                (out / "safari_history.json").write_text("[]")
                return 0, "", ""
        if not p.get("plugged", True):
            if a[:2] == ["usbmux", "list"]:
                return 0, "[]", ""
            return 1, "", "NoDeviceConnectedError"
        if a[:2] == ["usbmux", "list"]:
            return 0, json.dumps([{"UniqueDeviceID": UDID, "DeviceName": "iPhone",
                                   "ProductType": "iPhone14,5",
                                   "ProductVersion": "18.1",
                                   "ConnectionType": "USB"}]), ""
        if a[:2] == ["lockdown", "info"]:
            if not p.get("trusted"):
                return 1, "", "pymobiledevice3.exceptions.PairingDialogResponsePendingError"
            return 0, "log line\n" + json.dumps(INFO), ""
        if a[:2] == ["lockdown", "pair"]:
            p["pair_attempts"] = p.get("pair_attempts", 0) + 1
            if p["pair_attempts"] >= p.get("taps_trust_after", 1):
                p["trusted"] = True
                return 0, "", ""
            return 1, "", "PairingDialogResponsePendingError"
        if a[:2] == ["apps", "list"]:
            return 0, json.dumps(APPS), ""
        if a[:2] == ["profile", "list"]:
            return 0, json.dumps(PROFILES), ""
        if a[:2] == ["profile", "cloud-configuration"]:
            return 0, json.dumps(p.get("cloud", {})), ""
        if a[:2] == ["backup2", "encryption"]:
            rest = [x for x in a[2:] if x != "--backup-directory"]
            rest = [x for x in rest if not x.startswith(("/", "C:"))]
            if not rest:
                return 0, "on\n" if p.get("encrypted") else "off\n", ""
            if rest[0] == "on":
                p["encrypted"], p["pw"] = True, rest[1]
            else:
                if rest[1] != p.get("pw"):
                    return 1, "", "wrong password"
                p["encrypted"] = False
            return 0, "", ""
        if a[:2] == ["diagnostics", "battery"]:
            return 0, json.dumps({"IOPMPowerSource": {
                "DesignCapacity": 3000, "AppleRawMaxCapacity": 2700,
                "CycleCount": 214}}), ""
        if a[:2] == ["crash", "ls"]:
            return 0, "\n".join(p.get("crashes", [])), ""
        if a[:2] == ["backup2", "backup"]:
            d = Path(a[-1]) / UDID
            d.mkdir(parents=True)
            (d / "Manifest.db").write_text("x")
            p["backup_dir"] = str(d)
            for pct in (10, 50, 100):
                if on_line:
                    on_line(f"backup: {pct}%|####")
            return 0, "", ""
        return 1, "", f"unexpected {a}"


def make_helper(phone):
    tools = FakeTools(phone)
    root = Path(tempfile.mkdtemp())
    h = server.Helper(root,
                      device_factory=lambda t=None: device.Device(tools),
                      mvt_factory=lambda t=None: device.Mvt(tools))
    h.tools = tools
    h.min_free_gb = 0      # the test box's /tmp is small
    return h


class Analysis(unittest.TestCase):
    def test_low_disk_refuses_deep_scan(self):
        h = make_helper({"trusted": True})
        h.min_free_gb = 10 ** 9
        j = h.start_deep({})
        for _ in range(100):
            if j.state != "running":
                break
            time.sleep(0.02)
        self.assertEqual(j.state, "error")
        self.assertIn("free on this computer", j.message)

    def test_quick_scan_levels(self):
        r = scan.analyse(INFO, APPS, PROFILES, {}, IOCS)
        lv = {f["key"]: f["level"] for f in r["findings"]}
        self.assertEqual(lv["com.known.stalker"], "HIGH")
        self.assertEqual(lv["com.saurik.Cydia"], "HIGH")
        self.assertEqual(lv["com.side.loaded"], "HIGH")
        self.assertEqual(lv["com.corp.portal"], "MEDIUM")
        self.assertEqual(lv["profile:com.evil.mdm"], "HIGH")
        self.assertEqual(lv["profile:com.school.wifi"], "MEDIUM")
        self.assertNotIn("net.whatsapp.WhatsApp", lv)
        self.assertNotIn("com.newer.store", lv)      # App Store without signer field
        self.assertNotIn("com.apple.mobilesafari", lv)
        self.assertEqual(r["device"]["ios"], "18.1")
        self.assertEqual(r["stats"]["userApps"], 5)

    def test_supervision_and_old_ios(self):
        r = scan.analyse({**INFO, "ProductVersion": "15.7"}, {}, {},
                         {"IsSupervised": True, "OrganizationName": "Acme"})
        lv = {f["key"]: f["level"] for f in r["findings"]}
        self.assertEqual(lv["supervised"], "HIGH")
        self.assertEqual(lv["ios-old"], "INFO")

    def test_clean_phone(self):
        r = scan.analyse(INFO, {"net.whatsapp.WhatsApp": APPS["net.whatsapp.WhatsApp"]},
                         {}, {})
        self.assertEqual(r["findings"], [])

    def test_mvt_results(self):
        d = Path(tempfile.mkdtemp())
        (d / "sms_detected.json").write_text(json.dumps([
            {"matched_indicator": {"value": "x.com", "name": "Pegasus",
                                   "stix2_file_name": "pegasus.stix2"}}]))
        (d / "safari_detected.json").write_text(json.dumps([
            {"matched_indicator": {"value": "s.com",
                                   "stix2_file_name": "stalkerware.stix2"}}]))
        (d / "empty_detected.json").write_text("[]")
        r = scan.mvt_findings(d)
        lv = {f["key"]: f["level"] for f in r["findings"]}
        self.assertEqual(lv, {"mvt:sms": "CRITICAL", "mvt:safari": "HIGH"})
        self.assertEqual(r["matches"], 2)

    def test_error_classification(self):
        e = device.classify("Traceback...\npymobiledevice3.exceptions.PasswordRequiredError")
        self.assertEqual(e.code, "locked")
        self.assertEqual(device.classify("Failed to connect to usbmuxd socket").code, "tool")
        self.assertEqual(device.classify("boom").code, "error")


class Flow(unittest.TestCase):
    def test_status_trust_pair_quick(self):
        phone = {}
        h = make_helper(phone)
        s = h.status()
        self.assertEqual(s["state"], "trust")
        self.assertEqual(s["version"], VERSION)
        self.assertEqual(h.pair({})["state"], "ready")
        self.assertEqual(h.status()["state"], "ready")
        r = h.quick({"iocs": IOCS})
        self.assertTrue(any(f["key"] == "com.known.stalker" for f in r["findings"]))

    def test_unplugged(self):
        h = make_helper({"plugged": False})
        self.assertEqual(h.status()["state"], "none")

    def test_devtest_auto_readings(self):
        phone = {"trusted": True,
                 "crashes": ["panic-full-2026-01-01.ips", "JetsamEvent.ips",
                             "panic-base.ips"]}
        h = make_helper(phone)
        d = h.devtest({})
        self.assertEqual(d["model"], "iPhone14,5")
        self.assertEqual(d["serial"], "F2LXXXX")
        self.assertEqual(d["battery"]["cycle_count"], 214)
        self.assertEqual(d["battery"]["max_capacity_pct"], 90)  # 2700/3000
        self.assertEqual(d["panics"], 2)                        # two panic-*.ips

    def wait(self, h, job, states=("done", "error", "needs_password", "cancelled")):
        for _ in range(200):
            if h.jobs[job.id].state in states:
                return h.jobs[job.id]
            time.sleep(0.02)
        self.fail(f"job stuck in {job.state}: {job.stage}")

    def test_deep_scan_turns_encryption_on_and_back_off_and_cleans_up(self):
        phone = {"trusted": True, "mvt": {"sms": [
            {"matched_indicator": {"value": "bad.com", "name": "Pegasus",
                                   "stix2_file_name": "pegasus.stix2"}}]}}
        h = make_helper(phone)
        j = self.wait(h, h.start_deep({}))
        self.assertEqual(j.state, "done", j.message)
        self.assertEqual(j.progress, 100)
        self.assertEqual(j.result["findings"][0]["level"], "CRITICAL")
        self.assertFalse(phone["encrypted"])                 # put back
        self.assertEqual(phone["decrypt_pw"], phone["pw"])   # via env, not argv
        self.assertFalse(any(phone["pw"] in a for t, a in h.tools.calls
                             if t == "mvt-ios" for a in a))
        self.assertFalse(Path(phone["backup_dir"]).exists())  # backup deleted
        self.assertEqual(list((h.root / "work").iterdir()), [])

    def test_deep_scan_needs_customers_password(self):
        phone = {"trusted": True, "encrypted": True, "pw": "customers-own"}
        h = make_helper(phone)
        j = self.wait(h, h.start_deep({}))
        self.assertEqual(j.state, "needs_password")
        j = self.wait(h, h.start_deep({"password": "customers-own"}))
        self.assertEqual(j.state, "done", j.message)
        self.assertTrue(phone["encrypted"])     # theirs: left as it was
        self.assertEqual(j.result["findings"], [])

    def test_only_one_deep_scan(self):
        phone = {"trusted": True}
        h = make_helper(phone)
        stuck = server.Job("deep")
        h.jobs[stuck.id] = stuck
        with self.assertRaises(device.DeviceError):
            h.start_deep({})


class Http(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.phone = {"trusted": True}
        server.Handler.helper = make_helper(cls.phone)
        cls.srv = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        cls.port = cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def req(self, path, method="GET", body=None, origin=ORIGIN, host=None,
            token=None):
        h = {}
        if origin:
            h["Origin"] = origin
        if host:
            h["Host"] = host
        if token:
            h["X-Helper-Token"] = token
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        r = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}",
                                   data=data, headers=h, method=method)
        try:
            with urllib.request.urlopen(r) as resp:
                return resp.status, dict(resp.headers), json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as e:
            return e.code, dict(e.headers), json.loads(e.read() or b"{}")

    def token(self):
        return self.req("/ios/hello", "POST", {})[2]["token"]

    def test_status_allowed_origin(self):
        st, h, doc = self.req("/ios/status")
        self.assertEqual(st, 200)
        self.assertEqual(h["Access-Control-Allow-Origin"], ORIGIN)
        self.assertEqual(doc["state"], "ready")

    def test_other_sites_are_refused(self):
        for o in ("https://evil.example", None, "null"):
            st, h, _ = self.req("/ios/status", origin=o)
            self.assertEqual(st, 403, o)
            self.assertNotIn("Access-Control-Allow-Origin", h)
        st, _, _ = self.req("/ios/hello", "POST", {}, origin="https://evil.example")
        self.assertEqual(st, 403)

    def test_dns_rebinding_host_refused(self):
        st, _, _ = self.req("/ios/status", host="evil.example:%d" % self.port)
        self.assertEqual(st, 403)

    def test_token_required_for_actions(self):
        st, _, _ = self.req("/ios/scan/quick", "POST", {})
        self.assertEqual(st, 401)
        st, _, _ = self.req("/ios/scan/quick", "POST", {}, token="wrong")
        self.assertEqual(st, 401)
        st, _, doc = self.req("/ios/scan/quick", "POST", {"iocs": IOCS},
                              token=self.token())
        self.assertEqual(st, 200)
        self.assertIn("checked", doc)

    def test_preflight_has_private_network_header(self):
        r = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/ios/scan/quick", method="OPTIONS",
            headers={"Origin": ORIGIN, "Access-Control-Request-Method": "POST",
                     "Access-Control-Request-Private-Network": "true"})
        with urllib.request.urlopen(r) as resp:
            self.assertEqual(resp.status, 204)
            self.assertEqual(resp.headers["Access-Control-Allow-Private-Network"], "true")

    def test_health_without_origin(self):
        st, _, doc = self.req("/health", origin=None)
        self.assertEqual((st, doc["version"]), (200, VERSION))

    def test_job_endpoint(self):
        tok = self.token()
        st, _, doc = self.req("/ios/scan/deep", "POST", {}, token=tok)
        self.assertEqual(st, 200)
        jid = doc["job"]
        for _ in range(200):
            st, _, j = self.req(f"/ios/job/{jid}", token=tok)
            if j["state"] != "running":
                break
            time.sleep(0.02)
        self.assertEqual(j["state"], "done", j)
        st, _, _ = self.req("/ios/job/000000000000", token=tok)
        self.assertEqual(st, 404)


class Cli(unittest.TestCase):
    def test_parse_json_with_log_noise(self):
        self.assertEqual(device.parse_json('INFO x\n{"a": 1}\n'), {"a": 1})
        self.assertEqual(device.parse_json("[1, 2]"), [1, 2])

    def test_tool_cmd_runs_self(self):
        cmd = device.tool_cmd("pymobiledevice3")
        self.assertEqual(cmd[-2:], ["--run", "pymobiledevice3"])


if __name__ == "__main__":
    unittest.main()
