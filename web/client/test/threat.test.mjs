// node --test web/client/test   (no browser, no phone)
// The engine and the Android flow run against recorded phone output and a
// fake phone, matched against the real indicator snapshot shipped with the
// server.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parsePmList, parseDevicePolicy, parseComponentList, parseLauncherActivities,
  parseDumpsysPackage, parseThreatLines, parseQueryOp, parseSha256, analyse,
  looksGeneric, isSideloaded, verdict, preTicked, cleanable, hashTargets,
} from "../src/threat/engine.js";
import { collect, remediate, scan } from "../src/threat/android.js";

const IOCS = JSON.parse(readFileSync(
  new URL("../../threat-iocs.snapshot.json", import.meta.url)));
const famOf = (table, kind) => Object.entries(IOCS[table])
  .find(([, i]) => IOCS.families[i].kind === kind);
const [STALKER_PKG] = famOf("app", "stalkerware");
const [STALKER_CERT] = famOf("cert1", "stalkerware");
const [WATCH_PKG] = famOf("app", "watchware");
const [SPY_PKG] = famOf("app", "spyware");
const [STALKER_HASH] = famOf("sha256", "stalkerware");

const PLATFORM = "AA".repeat(32);
const app = (pkg, o = {}) => ({
  pkg, label: o.label ?? pkg.split(".").pop(), system: false, updatedSystem: false,
  enabled: true, launcher: true, installer: "com.android.vending", installed: 0,
  updated: 0, version: "1", uid: 10100, apk: `/data/app/~~x==/${pkg}-y==/base.apk`,
  cert1: [], cert256: ["BB".repeat(32)], perms: [], hooks: [], ...o,
});
const snapOf = (apps, o = {}) => ({
  apps: new Map(apps.map((a) => [a.pkg, a])), accessibility: [], listeners: [],
  policy: { admins: [], deviceOwner: "", profileOwner: "" }, installers: [],
  playProtect: { verifierEnable: "null", userConsent: "1" }, proxy: "null",
  alwaysOnVpn: "null", root: "", patch: "", hashes: new Map(), vt: new Map(),
  ...o,
});
const SYSTEM = [
  app("android", { label: "Android System", system: true, installer: "", cert256: [PLATFORM] }),
  app("com.android.packageinstaller", { system: true, installer: "", cert256: [PLATFORM] }),
  app("com.google.android.packageinstaller", { system: true, installer: "", cert256: [PLATFORM] }),
  app("com.sec.android.app.samsungapps", { system: true, installer: "", cert256: [PLATFORM] }),
  app("com.samsung.android.app.omcagent", { system: true, installer: "", cert256: [PLATFORM] }),
];
const byPkg = (r, pkg) => r.findings.find((f) => f.pkg === pkg && f.kind === "app");

// ------------------------------------------------------------ parsers

test("pm list packages -f -i -U, including '=' inside the path", () => {
  const m = parsePmList(
    "package:/data/app/~~Ab12==/com.foo.bar-Zx9==/base.apk=com.foo.bar  installer=com.android.vending uid:10234\n" +
    "package:/system/app/Gallery/Gallery.apk=com.sec.android.gallery3d  installer=null uid:10050\r\n" +
    "junk line\n");
  assert.equal(m.get("com.foo.bar").apk, "/data/app/~~Ab12==/com.foo.bar-Zx9==/base.apk");
  assert.equal(m.get("com.foo.bar").installer, "com.android.vending");
  assert.equal(m.get("com.foo.bar").uid, 10234);
  assert.equal(m.get("com.sec.android.gallery3d").installer, "");
  assert.equal(m.size, 2);
});

test("device_policy: admins, device owner, profile owner", () => {
  const text = `
Current Device Policy Manager state:
  Device Owner:
    admin=ComponentInfo{com.evil.mdm/com.evil.mdm.Admin}
    name=
  Profile Owner (User 10):
    admin=ComponentInfo{com.work.app/.WorkAdmin}
  Enabled Device Admins (User 0, provisioningState: 0):
    com.google.android.gms/.mdm.receivers.MdmDeviceAdminReceiver:
      uid=10123
    com.spy.thing/.AdminReceiver:
  Admin: ComponentInfo{com.google.android.gms/com.google.android.gms.mdm.receivers.MdmDeviceAdminReceiver}
  Admin: ComponentInfo{com.spy.thing/com.spy.thing.AdminReceiver}`;
  const p = parseDevicePolicy(text);
  assert.equal(p.deviceOwner, "com.evil.mdm/com.evil.mdm.Admin");
  assert.equal(p.profileOwner, "com.work.app/.WorkAdmin");
  assert.ok(p.admins.includes("com.spy.thing/com.spy.thing.AdminReceiver"));
});

test("component lists, launcher activities, dumpsys package, query-op, sha256", () => {
  assert.deepEqual(parseComponentList("null\n"), []);
  assert.deepEqual(parseComponentList("com.a/.S:com.b/com.b.Svc:com.a/.S\n"),
                   ["com.a/.S", "com.b/com.b.Svc"]);
  const l = parseLauncherActivities(
    "priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false\n" +
    "com.foo/.Main\npriority=0\ncom.bar/com.bar.ui.Start\n");
  assert.deepEqual([...l], ["com.foo", "com.bar"]);
  const d = parseDumpsysPackage(`
    versionName=4.2.1
    firstInstallTime=2026-11-03 10:11:12
    runtime permissions:
      android.permission.READ_SMS: granted=true, flags=[ USER_SET ]
      android.permission.CAMERA: granted=false, flags=[ ]
      android.permission.ACCESS_FINE_LOCATION: granted=true`);
  assert.deepEqual(d.perms.sort(), ["ACCESS_FINE_LOCATION", "READ_SMS"]);
  assert.equal(d.version, "4.2.1");
  assert.ok(d.installed > 0);
  assert.deepEqual(parseQueryOp("com.android.chrome\ncom.whatsapp\n\n"),
                   ["com.android.chrome", "com.whatsapp"]);
  assert.equal(parseSha256(`${"ab".repeat(32)}  /data/app/x/base.apk\n`), "ab".repeat(32));
  assert.equal(parseSha256("sha256sum: /x: Permission denied"), "");
});

test("helper JSON lines skip the page trailer and junk", () => {
  const m = parseThreatLines(
    '{"pkg":"com.a.b","label":"A","system":0,"cert1":["ab"],"perms":["READ_SMS"]}\n' +
    'not json\n{"total":1,"from":0,"to":1}\n');
  assert.equal(m.size, 1);
  assert.deepEqual(m.get("com.a.b").cert1, ["AB"]);
});

test("generic system-style names", () => {
  for (const l of ["System Service", "Sync", "WiFi", "Wi-Fi Update", "Android System Update",
                   "Update Service", "", "com.x.y"])
    assert.ok(looksGeneric(l, "com.x.y"), l);
  for (const l of ["WhatsApp", "Google Maps", "Samsung Health", "WiFi Analyzer Pro",
                   "Spotify", "Android Auto", "Device Care Plus Game"])
    assert.ok(!looksGeneric(l, "com.x.y"), l);
});

test("sideloaded: stores and OEM installers aren't, APK files and adb are", () => {
  const sys = new Set(SYSTEM.map((a) => a.pkg));
  assert.ok(!isSideloaded(app("a.b", { installer: "com.android.vending" }), sys));
  assert.ok(!isSideloaded(app("a.b", { installer: "com.samsung.android.app.omcagent" }), sys));
  assert.ok(isSideloaded(app("a.b", { installer: "com.google.android.packageinstaller" }), sys));
  assert.ok(isSideloaded(app("a.b", { installer: "" }), sys));
  assert.ok(isSideloaded(app("a.b", { installer: "com.android.chrome" }), sys));
});

// ------------------------------------------------------------ analyse

test("clean phone: nothing above INFO, careful wording", () => {
  const r = analyse(snapOf([...SYSTEM, app("com.whatsapp", { label: "WhatsApp",
    perms: ["READ_SMS", "RECORD_AUDIO", "ACCESS_FINE_LOCATION"] })]), IOCS);
  assert.equal(r.findings.length, 0);
  const v = verdict(r, new Date("2026-12-01T10:00:00Z"));
  assert.equal(v.level, "CLEAN");
  assert.match(v.text, /^No known stalkerware or spyware indicators were found as of 1 December 2026\. This does not guarantee/);
});

test("indicator matches: stalkerware HIGH, spyware CRITICAL, watchware MEDIUM", () => {
  const r = analyse(snapOf([...SYSTEM,
    app(STALKER_PKG), app(SPY_PKG), app(WATCH_PKG, { label: "Family Locator" }),
    app("com.renamed.spy", { label: "Calculator", cert1: [STALKER_CERT] }),
  ]), IOCS);
  assert.equal(byPkg(r, STALKER_PKG).level, "HIGH");
  assert.equal(byPkg(r, STALKER_PKG).ioc, "stalkerware");
  assert.equal(byPkg(r, SPY_PKG).level, "CRITICAL");
  assert.equal(byPkg(r, WATCH_PKG).level, "MEDIUM");
  const renamed = byPkg(r, "com.renamed.spy");
  assert.equal(renamed.level, "HIGH");
  assert.deepEqual(renamed.matchedBy, ["signing certificate"]);
  assert.equal(r.findings[0].level, "CRITICAL");      // worst first
  assert.equal(verdict(r).level, "CRITICAL");
  assert.ok(!cleanable(byPkg(r, SPY_PKG)));
  assert.ok(preTicked(byPkg(r, STALKER_PKG)));
  assert.ok(!preTicked(byPkg(r, WATCH_PKG)));
});

test("APK hash match", () => {
  const s = snapOf([...SYSTEM, app("com.hash.only", { label: "Notes" })]);
  s.hashes.set("com.hash.only", STALKER_HASH);
  assert.equal(byPkg(analyse(s, IOCS), "com.hash.only").level, "HIGH");
});

test("heuristics from the spec", () => {
  const s = snapOf([...SYSTEM,
    // sideloaded + accessibility -> HIGH
    app("com.side.acc", { label: "Battery Saver", installer: "com.google.android.packageinstaller" }),
    // Play + accessibility -> INFO only (password managers, Tasker...)
    app("com.lastpass.lpandroid", { label: "LastPass" }),
    // no icon + SMS/location -> MEDIUM
    app("com.hidden.sms", { label: "Notes", launcher: false, perms: ["READ_SMS", "ACCESS_FINE_LOCATION"] }),
    // generic name, not platform-signed -> MEDIUM
    app("com.sys.svc", { label: "System Service" }),
    // generic name but signed with the platform cert -> nothing
    app("com.oem.sync", { label: "Sync", cert256: [PLATFORM] }),
  ], {
    accessibility: ["com.side.acc/.A", "com.lastpass.lpandroid/.Fill"],
    playProtect: { verifierEnable: "0", userConsent: "-1" },
    installers: ["com.android.chrome", "com.android.vending", "com.side.acc"],
    proxy: "10.0.0.5:8888", root: "/system/xbin/su",
  });
  s.apps.set("com.android.chrome", app("com.android.chrome", { label: "Chrome" }));
  const r = analyse(s, IOCS);
  assert.equal(byPkg(r, "com.side.acc").level, "HIGH");
  assert.equal(byPkg(r, "com.lastpass.lpandroid").level, "INFO");
  assert.equal(byPkg(r, "com.hidden.sms").level, "MEDIUM");
  assert.equal(byPkg(r, "com.sys.svc").level, "MEDIUM");
  assert.equal(byPkg(r, "com.oem.sync"), undefined);
  const dev = Object.fromEntries(r.findings.filter((f) => f.kind === "device")
    .map((f) => [f.key, f]));
  assert.equal(dev.playprotect.level, "INFO");
  assert.equal(dev.proxy.level, "MEDIUM");
  assert.equal(dev.root.level, "MEDIUM");
  assert.deepEqual(dev.unknownsources.pkgs.sort(), ["com.android.chrome", "com.side.acc"]);
  // Hash the sideloaded app and anything MEDIUM+, not the clean Play ones.
  const t = hashTargets(s, r);
  assert.ok(t.includes("com.side.acc") && t.includes("com.hidden.sms"));
  assert.ok(!t.includes("com.lastpass.lpandroid"));
});

test("device admin, owners and VirusTotal", () => {
  const s = snapOf([...SYSTEM,
    app("com.adm.side", { label: "Helper", installer: "" }),
    app("com.work.mdm", { label: "Intune" }),
    app("com.vt.bad", { label: "Flashlight", installer: "" }),
    app("com.vt.meh", { label: "Torch", installer: "" }),
  ], { policy: { admins: ["com.adm.side/.R"], deviceOwner: "com.work.mdm/.A", profileOwner: "" } });
  s.hashes.set("com.vt.bad", "c".repeat(64));
  s.hashes.set("com.vt.meh", "d".repeat(64));
  s.vt.set("c".repeat(64), { status: "found", malicious: 23, engines: 70, label: "trojan.spy" });
  s.vt.set("d".repeat(64), { status: "found", malicious: 1, engines: 70 });
  const r = analyse(s, IOCS);
  assert.equal(byPkg(r, "com.adm.side").level, "HIGH");
  assert.equal(byPkg(r, "com.work.mdm").level, "MEDIUM");   // Play-installed owner
  assert.equal(byPkg(r, "com.vt.bad").level, "HIGH");
  assert.equal(byPkg(r, "com.vt.meh").level, "MEDIUM");
});

test("the phone maker's own add-ons aren't flagged (Galaxy Buds/Watch plugins)", () => {
  const OTHER = "CC".repeat(32);
  const r = analyse(snapOf([...SYSTEM,
    // Installed by Galaxy Wearable (not a store), no icon, reads notifications.
    app("com.samsung.accessory.pearlmgr", { label: "Galaxy Buds FE Manager", launcher: false,
      installer: "com.samsung.android.app.watchmanager", cert256: [PLATFORM] }),
    app("com.samsung.android.app.watchmanager", { label: "Galaxy Wearable", installer: "com.sec.android.app.samsungapps" }),
    // Same name pattern but someone else's key: still flagged.
    app("com.samsung.fake", { label: "Buds", launcher: false, installer: "", cert256: [OTHER] }),
    // Samsung's key but not Samsung's name: still flagged.
    app("org.spy.thing", { label: "Notes", launcher: false, installer: "", cert256: [PLATFORM] }),
    // AOSP name on a (possibly public test) platform key: still flagged.
    app("com.android.sysupdate", { label: "Update", launcher: false, installer: "", cert256: [PLATFORM] }),
  ], { listeners: ["com.samsung.accessory.pearlmgr/.N", "com.samsung.fake/.N", "org.spy.thing/.N",
                   "com.android.sysupdate/.N"] }), IOCS);
  assert.equal(byPkg(r, "com.samsung.accessory.pearlmgr"), undefined);
  assert.equal(byPkg(r, "com.samsung.fake").level, "MEDIUM");
  assert.equal(byPkg(r, "org.spy.thing").level, "MEDIUM");
  assert.equal(byPkg(r, "com.android.sysupdate").level, "MEDIUM");
});

test("system apps only flag on an indicator match", () => {
  const r = analyse(snapOf([...SYSTEM,
    app("com.oem.hidden", { system: true, installer: "", launcher: false,
                            perms: ["READ_SMS"], label: "System Service" })],
    { accessibility: ["com.oem.hidden/.X"] }), IOCS);
  assert.equal(byPkg(r, "com.oem.hidden"), undefined);
});

// ------------------------------------------------------------ fake phone

// Enough of a phone to run collect() and remediate() for real.
function fakePhone({ admins = [], adminRemovable = true, uninstallable = true, helper = true } = {}) {
  const apps = new Map([
    ["com.spy.app", { installer: "com.google.android.packageinstaller", system: false }],
    ["com.whatsapp", { installer: "com.android.vending", system: false }],
    ["android", { installer: "", system: true }],
  ]);
  const disabled = new Set();
  let acc = "com.spy.app/com.spy.app.Acc:com.whatsapp/.X";
  const calls = [];
  const sh = async (cmd) => {
    calls.push(cmd);
    if (cmd.startsWith("pm list packages -f -i -U"))
      return [...apps].map(([p, a]) => `package:/data/app/~~q==/${p}-r==/base.apk=${p}  installer=${a.installer || "null"} uid:10${p.length}`).join("\n");
    if (cmd === "pm list packages -3") return [...apps].filter(([, a]) => !a.system).map(([p]) => `package:${p}`).join("\n");
    if (cmd === "pm list packages -d") return [...disabled].map((p) => `package:${p}`).join("\n");
    let m;
    if ((m = cmd.match(/^pm list packages -d (\S+)$/))) return disabled.has(m[1]) ? `package:${m[1]}` : "";
    if ((m = cmd.match(/^pm list packages (\S+)$/))) return apps.has(m[1]) ? `package:${m[1]}` : "";
    if (cmd.startsWith("cmd package query-activities")) return [...apps.keys()].filter((p) => p !== "com.spy.app").map((p) => `${p}/.Main`).join("\n");
    if (cmd.startsWith("dumpsys package ")) return "runtime permissions:\n  android.permission.READ_SMS: granted=true\n";
    if (cmd === "settings get secure enabled_accessibility_services") return acc || "null";
    if ((m = cmd.match(/^settings put secure enabled_accessibility_services '(.*)'$/))) { acc = m[1]; return ""; }
    if (cmd === "settings delete secure enabled_accessibility_services") { acc = ""; return "Deleted 1 rows"; }
    if (cmd === "dumpsys device_policy") return admins.map((c) => `Admin: ComponentInfo{${c}}`).join("\n");
    if ((m = cmd.match(/^dpm remove-active-admin --user 0 (\S+)/))) {
      if (!adminRemovable) return "Error: Attempt to remove non-test admin";
      admins = admins.filter((c) => c !== m[1]);
      return "Success: Admin removed";
    }
    if ((m = cmd.match(/^pm uninstall (?:--user 0 )?(\S+)/))) {
      if (!uninstallable) return "Failure [DELETE_FAILED_INTERNAL_ERROR]";
      apps.delete(m[1]);
      return "Success";
    }
    if ((m = cmd.match(/^pm disable-user --user 0 (\S+)/))) {
      disabled.add(m[1]);
      return `Package ${m[1]} new state: disabled-user`;
    }
    if (cmd.startsWith("sha256sum ")) return `${"e".repeat(64)}  path`;
    if (cmd.startsWith("getprop ro.build.version.security_patch")) return "2026-11-01\n";
    return "";
  };
  const runHelper = async () => {
    if (!helper) throw new Error("app_process: not found");
    return "";
  };
  return { sh, runHelper, calls, apps, disabled, get acc() { return acc; }, get admins() { return admins; } };
}

test("collect falls back to pm + dumpsys when the helper can't run", async () => {
  const p = fakePhone({ helper: false });
  const snap = await collect(p.sh, p.runHelper);
  assert.equal(snap.helperOk, false);
  const spy = snap.apps.get("com.spy.app");
  assert.equal(spy.launcher, false);
  assert.equal(spy.installer, "com.google.android.packageinstaller");
  assert.deepEqual(spy.perms, ["READ_SMS"]);
  assert.equal(snap.apps.get("android").system, true);
  assert.equal(snap.patch, "2026-11-01");
  const r = analyse(snap, IOCS);
  assert.equal(byPkg(r, "com.spy.app").level, "HIGH");   // sideloaded + accessibility
});

test("collect pages through the helper until the total", async () => {
  const p = fakePhone();
  const seen = [];
  const runHelper = async (off, n) => {
    seen.push(off);
    const all = ["com.a.one", "com.a.two", "com.a.three"];
    const page = all.slice(off, off + 2);
    return page.map((pkg) => JSON.stringify({ pkg, system: 0, cert1: [], cert256: [] })).join("\n") +
      `\n{"total":${all.length},"from":${off},"to":${off + page.length}}`;
  };
  // Page size is fixed at 60 in collect(); emulate a short helper by
  // returning 2 a page — collect must keep going until to >= total.
  const snap = await collect(p.sh, async (off) => runHelper(off === 0 ? 0 : 2));
  assert.equal(seen.length, 2);
  assert.ok(snap.helperOk);
  assert.ok(snap.apps.has("com.a.three"));
});

test("full scan hashes sideloaded apps on the phone", async () => {
  const p = fakePhone({ helper: false });
  const { snap } = await scan(p.sh, p.runHelper, IOCS, () => {});
  assert.ok(snap.hashes.has("com.spy.app"));
  assert.ok(!snap.hashes.has("com.whatsapp"));
  assert.ok(p.calls.some((c) => c.startsWith("sha256sum '/data/app/")));
});

test("fallback mode (no labels, no certs) doesn't call every app generic", async () => {
  const p = fakePhone({ helper: false });
  const r = analyse(await collect(p.sh, p.runHelper), IOCS);
  assert.equal(byPkg(r, "com.whatsapp")?.level ?? "INFO", "INFO");
});

test("remediate: admin, accessibility, force-stop, uninstall, re-check — in that order", async () => {
  const p = fakePhone({ admins: ["com.spy.app/com.spy.app.Admin"] });
  const r = await remediate(p.sh, { pkg: "com.spy.app", key: "com.spy.app" });
  assert.equal(r.ok, true);
  assert.equal(r.how, "uninstalled");
  assert.ok(!p.apps.has("com.spy.app"));
  assert.equal(p.acc, "com.whatsapp/.X");       // only the spy's service removed
  const order = ["dpm remove-active-admin", "settings put secure enabled_accessibility_services",
                 "am force-stop com.spy.app", "pm uninstall com.spy.app", "pm list packages com.spy.app"]
    .map((c) => p.calls.findIndex((x) => x.startsWith(c)));
  assert.ok(order.every((i) => i >= 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test("remediate: admin Android won't drop -> stop and ask the tech", async () => {
  const p = fakePhone({ admins: ["com.spy.app/.Admin"], adminRemovable: false });
  const r = await remediate(p.sh, { pkg: "com.spy.app", key: "com.spy.app" });
  assert.equal(r.ok, false);
  assert.equal(r.needsManualAdmin, true);
  assert.ok(p.apps.has("com.spy.app"));
  assert.ok(p.calls.some((c) => c.includes("APPLICATION_DETAILS_SETTINGS")));
  assert.ok(!p.calls.some((c) => c.startsWith("pm uninstall")));
});

test("remediate: uninstall refused -> disabled instead", async () => {
  const p = fakePhone({ uninstallable: false });
  const r = await remediate(p.sh, { pkg: "com.spy.app", key: "com.spy.app" });
  assert.equal(r.ok, true);
  assert.equal(r.how, "disabled");
  assert.ok(p.disabled.has("com.spy.app"));
});

test("remediate refuses a malformed package name", async () => {
  const p = fakePhone();
  const r = await remediate(p.sh, { pkg: "com.x; reboot", key: "x" });
  assert.equal(r.ok, false);
  assert.equal(p.calls.length, 0);
});
