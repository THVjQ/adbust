// Threat scan: reading the phone and cleaning it, over the page's existing
// adb connection. `sh` runs one adb shell command and resolves its output.
// Nothing is pulled off the phone: APK hashes are computed ON the phone with
// sha256sum, and only the hash ever leaves it (for VirusTotal).

import {
  PKG_RE, parseThreatLines, parsePmList, parsePkgNames, parseLauncherActivities,
  parseDumpsysPackage, parseComponentList, parseDevicePolicy, parseQueryOp,
  parseSha256, analyse, hashTargets,
} from "./engine.js";

const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const safe = async (p, fallback = "") => { try { return await p; } catch { return fallback; } };

/**
 * Read everything the scan needs. `runHelper(offset, count)` resolves one
 * page of `AppList --threat` output from the on-phone dex helper (or
 * throws), `progress(text)` reports.
 */
export async function collect(sh, runHelper, progress = () => {}) {
  progress("Reading installed apps and their signing certificates…");
  let apps = new Map();
  let helperOk = false;
  try {
    // Read in pages of 60: one reply with every app can get cut short.
    const pages = [];
    for (let off = 0; ; off += 60) {
      const out = await runHelper(off, 60);
      const end = out.match(/\{"total":(\d+),"from":(\d+),"to":(\d+)\}/);
      if (!end) throw new Error("helper reply was cut short");
      pages.push(out);
      progress(`Reading installed apps… ${end[3]} of ${end[1]}`);
      if (+end[3] >= +end[1]) break;
    }
    apps = parseThreatLines(pages.join("\n"));
    helperOk = apps.size > 0;
  } catch (e) {
    console.warn("threat helper failed, using pm/dumpsys", e);
  }

  // The commands from the spec run regardless: they cross-check the helper
  // and fill in anything it couldn't read.
  const pm = parsePmList(await safe(sh("pm list packages -f -i -U")));
  const third = parsePkgNames(await safe(sh("pm list packages -3")));
  const disabled = parsePkgNames(await safe(sh("pm list packages -d")));
  if (!helperOk) {
    progress("Helper unavailable — reading each app with dumpsys (slower, no certificates)…");
    const launchers = parseLauncherActivities(await safe(sh(
      "cmd package query-activities --brief -a android.intent.action.MAIN " +
      "-c android.intent.category.LAUNCHER")));
    for (const [pkg, p] of pm) {
      apps.set(pkg, {
        pkg, label: "", system: !third.has(pkg), updatedSystem: false,
        enabled: !disabled.has(pkg), launcher: launchers.has(pkg),
        installer: p.installer, installed: 0, updated: 0, version: "",
        uid: p.uid, apk: p.apk, cert1: [], cert256: [], perms: [], hooks: [],
        source: "pm",
      });
    }
    let i = 0;
    const users = [...apps.values()].filter((a) => !a.system);
    for (const a of users) {
      progress(`Reading app ${++i} of ${users.length}…`);
      Object.assign(a, parseDumpsysPackage(
        await safe(sh(`dumpsys package ${a.pkg}`))));
    }
  } else {
    for (const [pkg, p] of pm) {
      const a = apps.get(pkg);
      if (!a) continue;
      if (!a.apk) a.apk = p.apk;
      if (!a.installer && p.installer) a.installer = p.installer;
    }
  }

  progress("Checking accessibility, notification access and device admins…");
  const accessibility = parseComponentList(
    await safe(sh("settings get secure enabled_accessibility_services")));
  const listeners = parseComponentList(
    await safe(sh("settings get secure enabled_notification_listeners")));
  const policy = parseDevicePolicy(await safe(sh("dumpsys device_policy")));
  const installers = parseQueryOp(await safe(sh(
    "cmd appops query-op --user 0 REQUEST_INSTALL_PACKAGES allow 2>/dev/null")));

  progress("Checking Play Protect, proxy, VPN and root…");
  const g = async (cmd) => (await safe(sh(cmd))).trim();
  const playProtect = {
    verifierEnable: await g("settings get global package_verifier_enable"),
    userConsent: await g("settings get global package_verifier_user_consent"),
  };
  const legacyUnknown = await g("settings get secure install_non_market_apps");
  const proxy = await g("settings get global http_proxy");
  const alwaysOnVpn = await g("settings get secure always_on_vpn_app");
  const privateDns = `${await g("settings get global private_dns_mode")} ` +
                     `${await g("settings get global private_dns_specifier")}`;
  const root = (await g("command -v su || ls /system/xbin/su /sbin/su " +
                        "/system/bin/su 2>/dev/null | head -1"))
    .split("\n")[0].trim();
  const magisk = [...apps.keys()].find((p) =>
    /^(com\.topjohnwu\.magisk|me\.weishu\.kernelsu|eu\.chainfire\.supersu|me\.bmax\.apatch)$/.test(p));
  const patch = await g("getprop ro.build.version.security_patch");

  return {
    apps, helperOk, disabled, accessibility, listeners, policy, installers,
    playProtect, legacyUnknown, proxy, alwaysOnVpn, privateDns,
    root: root || (magisk ? `${magisk} installed` : ""),
    patch: /^\d{4}-\d\d-\d\d$/.test(patch) ? patch : "",
    hashes: new Map(), vt: new Map(),
  };
}

// SHA-256 of each target's base APK, computed on the phone.
export async function hashApks(sh, snap, pkgs, progress = () => {}) {
  let i = 0;
  for (const pkg of pkgs) {
    const apk = snap.apps.get(pkg)?.apk;
    if (!apk || !apk.startsWith("/")) continue;
    progress(`Fingerprinting app ${++i} of ${pkgs.length}…`);
    const h = parseSha256(await safe(sh(`sha256sum ${quote(apk)} 2>/dev/null`)));
    if (h) snap.hashes.set(pkg, h);
  }
}

/** Full scan: collect → first pass → hash what matters → final pass. */
export async function scan(sh, runHelper, iocs, progress) {
  const snap = await collect(sh, runHelper, progress);
  const first = analyse(snap, iocs);
  await hashApks(sh, snap, hashTargets(snap, first), progress);
  return { snap, result: analyse(snap, iocs) };
}

// ------------------------------------------------------------ remediation

async function revokeSecure(sh, key, pkg) {
  const raw = (await safe(sh(`settings get secure ${key}`))).trim();
  const cur = raw && raw !== "null" ? raw : "";
  const next = cur.split(":").filter((c) => c && !c.startsWith(pkg + "/")).join(":");
  if (next === cur) return false;
  if (next) await sh(`settings put secure ${key} ${quote(next)}`);
  else await sh(`settings delete secure ${key}`);
  return true;
}

/**
 * Clean one app, following the spec's order. Returns
 *   { ok, steps: [{step, ok, detail}], needsManualAdmin }
 * `needsManualAdmin` means device admin couldn't be dropped from adb; App
 * info is open on the phone, and the tech turns admin off there and retries.
 */
export async function remediate(sh, f) {
  const pkg = f.pkg;
  if (!PKG_RE.test(pkg || "")) return { ok: false, steps: [{ step: "check", ok: false, detail: "bad package name" }] };
  const steps = [];
  const log = (step, ok, detail = "") => steps.push({ step, ok, detail });

  // 1. Device admin
  const policy = parseDevicePolicy(await safe(sh("dumpsys device_policy")));
  const admins = policy.admins.filter((c) => c.startsWith(pkg + "/"));
  for (const comp of admins) {
    const out = await safe(sh(`dpm remove-active-admin --user 0 ${comp} 2>&1`), "error");
    const ok = /Success/i.test(out);
    log("Remove device admin", ok, ok ? comp : out.trim().split("\n").pop());
  }
  const after = parseDevicePolicy(await safe(sh("dumpsys device_policy")))
    .admins.some((c) => c.startsWith(pkg + "/"));
  if (after) {
    await safe(sh("am start -a android.settings.APPLICATION_DETAILS_SETTINGS " +
                  `-d package:${pkg}`));
    log("Remove device admin", false,
        "Android refused from USB. App info is open on the phone: turn off its " +
        "device admin (Settings → Security → Device admin apps), then press Retry.");
    return { ok: false, steps, needsManualAdmin: true };
  }

  // 2. Accessibility and notification access
  if (await revokeSecure(sh, "enabled_accessibility_services", pkg))
    log("Remove accessibility access", true);
  if (await revokeSecure(sh, "enabled_notification_listeners", pkg))
    log("Remove notification access", true);

  // 3. Stop it
  await safe(sh(`am force-stop ${pkg}`));
  log("Force stop", true);

  // 4. Uninstall, falling back to disabling it
  let out = await safe(sh(`pm uninstall ${pkg} 2>&1`), "error");
  if (!/Success/.test(out))
    out = await safe(sh(`pm uninstall --user 0 ${pkg} 2>&1`), "error");
  let how = "";
  if (/Success/.test(out)) how = "uninstalled";
  else {
    log("Uninstall", false, out.trim().split("\n").pop() || "failed");
    out = await safe(sh(`pm disable-user --user 0 ${pkg} 2>&1`), "error");
    if (/disabled|new state/i.test(out)) how = "disabled";
    else log("Disable", false, out.trim().split("\n").pop() || "failed");
  }
  if (how) log(how === "uninstalled" ? "Uninstall" : "Disable", true);

  // 5. Re-check it's really gone
  const present = parsePkgNames(await safe(sh(`pm list packages ${pkg}`))).has(pkg);
  const enabled = !parsePkgNames(await safe(sh(`pm list packages -d ${pkg}`))).has(pkg);
  const gone = how === "uninstalled" ? !present : (!present || !enabled);
  log("Re-scan", gone, gone
    ? (how === "uninstalled" ? "no longer installed" : "installed but disabled")
    : "still present and enabled");
  return { ok: gone, how, steps };
}
