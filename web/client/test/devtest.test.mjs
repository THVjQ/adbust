// Device testing: report format (Phase 1) and the Android sweep parsers (Phase 2).
import test from "node:test";
import assert from "node:assert/strict";
import {
  blankReport, reportHtml, reportJson, reportName, setResult, summary, TESTS,
} from "../src/devtest/report.js";
import {
  battery, biometric, bluetooth, cameras, cellular, charging, haptics,
  moisture, nfc, sensors, storage, wifi, wirelessCharging,
} from "../src/devtest/sweep.js";

test("report: blank, set results, summary", () => {
  const r = blankReport({ device: { maker: "Samsung", model: "SM-S928B", serial: "R5CX", os: "15" },
                          tech: "Jeff", ticket: "1234", now: new Date("2026-12-03T04:00:00Z") });
  assert.equal(r.tests.length, TESTS.length);
  assert.ok(r.tests.every((t) => t.result === "skip"));
  setResult(r, "battery", { result: "pass", how: "auto", note: "good" });
  setResult(r, "touch", { result: "fail", how: "auto", note: "dead zone" });
  setResult(r, "speaker", { result: "pass", how: "prompt" });
  const s = summary(r);
  assert.deepEqual([s.pass, s.fail, s.skip, s.tested, s.passed], [2, 1, TESTS.length - 3, 3, false]);
  assert.throws(() => setResult(r, "nope", { result: "pass" }));
  assert.throws(() => setResult(r, "battery", { result: "maybe" }));
  const json = JSON.parse(reportJson(r));
  assert.equal(json.summary.fail, 1);
  assert.equal(json.device.serial, "R5CX");
  assert.equal(reportName(r, "json"), "device-test-SM-S928B-R5CX-2026-12-03.json");
  const html = reportHtml(r);
  assert.match(html, /1 FAILED/);
  assert.match(html, /dead zone/);
  assert.match(html, /Samsung SM-S928B/);
});

test("report html is injection-safe", () => {
  const r = blankReport({ device: { model: "<img src=x onerror=1>" } });
  setResult(r, "battery", { result: "pass", note: "<script>bad</script>" });
  const html = reportHtml(r);
  assert.ok(!html.includes("<script>bad"));
  assert.ok(html.includes("&lt;script&gt;bad"));
});

test("battery health", () => {
  assert.equal(battery("level: 82\nhealth: 2").result, "pass");
  assert.match(battery("level: 82\nhealth: 2").note, /good, charge 82%/);
  assert.equal(battery("health: 4").result, "fail");
  assert.equal(battery("health: 1").result, "skip");
});

test("charging: plugged vs not", () => {
  assert.equal(charging("AC powered: true\nstatus: 2\nMax charging current: 1500000").result, "pass");
  assert.match(charging("USB powered: true\nstatus: 2\nMax charging current: 900000").note, /USB.*900 mA/);
  assert.equal(charging("AC powered: false\nUSB powered: false\nWireless powered: false\nstatus: 3").result, "skip");
  assert.equal(wirelessCharging("Wireless powered: true").result, "pass");
  assert.equal(wirelessCharging("Wireless powered: false").result, "skip");
});

test("cellular signal", () => {
  assert.equal(cellular("mSimState=ABSENT").result, "skip");
  assert.equal(cellular("IN_SERVICE\nmDbm=-85").result, "pass");
  assert.match(cellular("IN_SERVICE\nmDbm=-85").note, /-85 dBm/);
  assert.equal(cellular("IN_SERVICE\nrsrp=-118").result, "fail");
  assert.equal(cellular("mVoiceRegState=1(OUT_OF_SERVICE)").result, "fail");
});

test("wifi / bluetooth / nfc", () => {
  assert.equal(wifi('Wi-Fi is enabled\nmNetworkInfo CONNECTED\nSSID: "ShopWiFi"').result, "pass");
  assert.match(wifi('Wi-Fi is enabled\nmNetworkInfo CONNECTED\nSSID: "ShopWiFi"').note, /ShopWiFi/);
  assert.equal(wifi("Wi-Fi is disabled").result, "skip");
  assert.equal(bluetooth("enabled: true\nstate: ON").result, "pass");
  assert.equal(bluetooth("enabled: false\nstate: OFF").result, "skip");
  assert.equal(nfc("mState=on").result, "pass");
  assert.equal(nfc("Can't find service: nfc").result, "skip");
  assert.match(nfc("Can't find service: nfc").note, /No NFC/);
});

test("cameras: count + facing", () => {
  assert.equal(cameras("Camera 0 information:\n Facing: BACK\nCamera 1 information:\n Facing: FRONT").result, "pass");
  assert.match(cameras("Camera 0 information:\n Facing: BACK\nCamera 1 information:\n Facing: FRONT").note, /front \+ back/);
  assert.equal(cameras("Number of camera devices: 3").result, "pass");
  assert.equal(cameras("Camera 0 information:\n Facing: BACK").result, "skip");
  assert.equal(cameras("").result, "skip");
});

test("biometric: hardware present", () => {
  assert.equal(biometric("Sensor id 0: ... enrolledCount=2").result, "pass");
  assert.match(biometric("getEnrolledFingerprints\nFaceManager hasEnrolledFace").note, /fingerprint \+ face/);
  assert.equal(biometric("nothing here").result, "skip");
});

test("sensors: core present vs missing", () => {
  assert.equal(sensors("accelerometer\ngyroscope\nproximity\nlight\nmagnetometer").result, "pass");
  assert.equal(sensors("gyroscope only\nlight").result, "fail");
  assert.match(sensors("accelerometer\nproximity").note, /accelerometer/);
  assert.equal(sensors("").result, "skip");
});

test("storage: free space", () => {
  assert.equal(storage("/dev/block/dm-5  115000000 40000000 70000000  37% /data").result, "pass");
  assert.match(storage("/dev/block/dm-5  115000000 40000000 70000000  37% /data").note, /GB free/);
  assert.equal(storage("/dev/block/dm-5  115000000 114500000 500000  99% /data").result, "fail");
  assert.equal(storage("no data line").result, "skip");
});

test("haptics: always a prompt", () => {
  assert.equal(haptics("done").result, "skip");
  assert.equal(haptics("done").how, "prompt");
  assert.match(haptics("Unknown command").note, /Settings/);
});

test("moisture: fail on wet, pass on dry, skip on unknown", () => {
  assert.equal(moisture("moisture detected").result, "fail");
  assert.equal(moisture("mIsWaterDamage=false").result, "pass");
  assert.equal(moisture("nothing relevant").result, "skip");
  assert.equal(moisture("moisture not detected").result, "pass");
});
