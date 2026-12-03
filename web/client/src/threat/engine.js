// Threat scan engine: pure functions, no DOM and no adb. android.js feeds it
// what it read off the phone; it returns findings. Kept pure so it can be
// tested in Node against recorded phone output (tests/threat_engine.test.mjs).
//
// Levels, worst first:
//   CRITICAL  matches a mercenary-spyware IOC (MVT / Amnesty). Don't touch:
//             refer to an expert and preserve the phone as-is.
//   HIGH      known stalkerware (Echap list), or sideloaded + accessibility /
//             device admin, or a VirusTotal majority verdict.
//   MEDIUM    looks wrong but could be legitimate: hidden + spying permissions,
//             fake system name, monitoring ("watchware") apps, proxies.
//   INFO      worth a look with the customer: Play Protect off, apps allowed
//             to install apps, everything holding accessibility/notification
//             access, root, old security patch.

export const LEVELS = ["CRITICAL", "HIGH", "MEDIUM", "INFO"];
export const levelRank = (l) => LEVELS.length - LEVELS.indexOf(l); // CRITICAL highest
const worse = (a, b) => (levelRank(a) >= levelRank(b) ? a : b);

export const PKG_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
// Reading lists: also accepts "android" itself (the platform package, which
// carries the platform signing certificate). Removal still needs PKG_RE.
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;

// App stores. Anything installed by one of these is not "sideloaded".
export const STORES = new Set([
  "com.android.vending",                 // Google Play
  "com.google.android.feedback",         // old Play installs
  "com.google.android.apps.work.clouddpc", // managed Google Play
  "com.sec.android.app.samsungapps",     // Galaxy Store
  "com.huawei.appmarket",                // AppGallery
  "com.hihonor.appmarket",
  "com.xiaomi.market", "com.xiaomi.mipicks", "com.miui.packageinstaller.market",
  "com.oppo.market", "com.heytap.market", "com.bbk.appstore", // Oppo/Realme, Vivo
  "com.amazon.venezia",                  // Amazon Appstore
  "com.motorola.ccc.ota",
]);
// The "install this APK file" screens. An app installed by one of these was
// sideloaded from a downloaded file, even though the installer is a system app.
export const PACKAGE_INSTALLERS = new Set([
  "com.google.android.packageinstaller", "com.android.packageinstaller",
  "com.samsung.android.packageinstaller", "com.miui.packageinstaller",
  "com.android.shell", "adb",
]);

const SMS = ["READ_SMS", "RECEIVE_SMS", "SEND_SMS", "RECEIVE_MMS", "RECEIVE_WAP_PUSH"];
const LOCATION = ["ACCESS_FINE_LOCATION", "ACCESS_COARSE_LOCATION", "ACCESS_BACKGROUND_LOCATION"];
const MIC = ["RECORD_AUDIO"];
const CALLS = ["READ_CALL_LOG", "PROCESS_OUTGOING_CALLS"];
const CAMERA = ["CAMERA"];

// Words a fake "system" app hides behind. A label made only of these, with at
// least one of the STRONG ones, reads as a disguise.
const GENERIC_WORDS = new Set([
  "system", "service", "services", "sync", "syncing", "update", "updates",
  "updater", "wifi", "wi", "fi", "android", "google", "samsung", "settings",
  "security", "device", "phone", "framework", "core", "process", "battery",
  "manager", "health", "cloud", "backup", "data", "internet", "network", "sim",
  "app", "apps", "support", "play", "ui", "power", "care", "mobile",
  "connectivity", "location", "accessibility", "helper", "provider", "storage",
  "info", "kit", "os", "the", "and", "for", "monitor", "agent", "daemon",
  "config", "configuration", "certificate", "keyboard", "media", "server",
]);
const STRONG_GENERIC = new Set([
  "system", "service", "services", "sync", "update", "updates", "updater",
  "wifi", "framework", "process", "core", "settings", "daemon", "agent",
]);

export function looksGeneric(label, pkg) {
  const l = (label || "").trim().toLowerCase();
  if (!l || l === (pkg || "").toLowerCase()) return true;
  const words = l.split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length) return true;
  return words.every((w) => GENERIC_WORDS.has(w)) &&
         words.some((w) => STRONG_GENERIC.has(w) || w === "wi");
}

// ------------------------------------------------------------ parsers

// `AppList --threat`: one JSON object per line.
export function parseThreatLines(text) {
  const apps = new Map();
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let a;
    try { a = JSON.parse(t); } catch { continue; }
    if (!a || !NAME_RE.test(a.pkg || "")) continue;
    apps.set(a.pkg, {
      pkg: a.pkg, label: a.label || "", system: !!a.system,
      updatedSystem: !!a.updatedSystem, enabled: !!a.enabled,
      launcher: !!a.launcher, installer: a.installer || "",
      installed: Number(a.installed) || 0, updated: Number(a.updated) || 0,
      version: a.version || "", uid: Number(a.uid) || 0, apk: a.apk || "",
      cert1: (a.cert1 || []).map((c) => c.toUpperCase()),
      cert256: (a.cert256 || []).map((c) => c.toUpperCase()),
      perms: a.perms || [], hooks: a.hooks || [], source: "helper",
    });
  }
  return apps;
}

// `pm list packages -f -i -U`:
//   package:/data/app/~~x==/com.foo-y==/base.apk=com.foo  installer=com.android.vending uid:10234
// The path can itself contain "=", so the package is after the LAST "=" of
// the first field.
export function parsePmList(text) {
  const out = new Map();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("package:")) continue;
    const m = line.match(/^package:(\S+)=([A-Za-z][\w.]*)(?:\s|$)/);
    if (!m || !NAME_RE.test(m[2])) continue;
    const inst = line.match(/\binstaller=(\S+)/);
    const uid = line.match(/\buid:(\d+)/);
    out.set(m[2], {
      pkg: m[2], apk: m[1],
      installer: inst && inst[1] !== "null" ? inst[1] : "",
      uid: uid ? Number(uid[1]) : 0,
    });
  }
  return out;
}

// `pm list packages -d` / `-3` / `-s`: just names.
export function parsePkgNames(text) {
  const s = new Set();
  for (const m of text.matchAll(/^package:([A-Za-z][\w.]*)\s*$/gm)) s.add(m[1]);
  return s;
}

// `cmd package query-activities --brief -a MAIN -c LAUNCHER`:
//   priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false
//   com.foo/.MainActivity
export function parseLauncherActivities(text) {
  const s = new Set();
  for (const m of text.matchAll(/^\s*([A-Za-z][\w.]*)\/[\w.$]+\s*$/gm)) s.add(m[1]);
  return s;
}

// `dumpsys package <pkg>` (fallback when the helper can't run): granted
// runtime/install permissions and the install time.
export function parseDumpsysPackage(text) {
  const perms = new Set();
  for (const m of text.matchAll(/android\.permission\.([A-Z_]+): granted=true/g))
    perms.add(m[1]);
  const fi = text.match(/firstInstallTime=(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/);
  const ver = text.match(/versionName=(\S+)/);
  return {
    perms: [...perms],
    installed: fi ? Date.parse(fi[1].replace(" ", "T")) || 0 : 0,
    version: ver ? ver[1] : "",
  };
}

// `settings get secure enabled_accessibility_services` and friends:
// colon-separated component names, or "null".
export function parseComponentList(text) {
  const raw = (text || "").trim();
  if (!raw || raw === "null") return [];
  return [...new Set(raw.split(":").map((c) => c.trim())
    .filter((c) => /^[A-Za-z][\w.]*\/[\w.$]+$/.test(c)))];
}

// `dumpsys device_policy`: active admins, plus the device / profile owner.
export function parseDevicePolicy(text) {
  const admins = [];
  const seen = new Set();
  for (const m of text.matchAll(/ComponentInfo\{([A-Za-z][\w.]*)\/([\w.$]+)\}/g)) {
    const c = `${m[1]}/${m[2]}`;
    if (!seen.has(c)) { seen.add(c); admins.push(c); }
  }
  const owner = (title) => {
    const i = text.search(title);
    if (i < 0) return "";
    const m = text.slice(i, i + 600).match(/ComponentInfo\{([A-Za-z][\w.]*)\/([\w.$]+)\}/);
    return m ? `${m[1]}/${m[2]}` : "";
  };
  return {
    admins,
    deviceOwner: owner(/Device Owner:/),
    profileOwner: owner(/Profile Owner \(User \d+\):/),
  };
}

// `cmd appops query-op REQUEST_INSTALL_PACKAGES allow`: package per line.
export const parseQueryOp = (text) =>
  [...parsePkgNames(text.split("\n").map((l) => {
    const t = l.trim();
    return NAME_RE.test(t) && t.includes(".") ? `package:${t}` : l;
  }).join("\n"))];

// `sha256sum <path>` lines: "<hex>  <path>"
export function parseSha256(text) {
  const m = (text || "").match(/^([0-9a-f]{64})\b/m);
  return m ? m[1] : "";
}

// ------------------------------------------------------------ helpers

/** "com.samsung.accessory.x" → "com.samsung" (the maker's part of the name). */
export const vendorPrefix = (pkg) => String(pkg).split(".").slice(0, 2).join(".");

/**
 * Signed with a key the phone's firmware apps use, under a package name the
 * same firmware apps use. AOSP names (android.*, com.android.*) don't count:
 * some cheap firmwares are signed with Android's public test keys.
 */
export function makersOwn(app, certPrefixes) {
  if (app.source === "pm") return false;        // no certificates in the fallback
  const pre = vendorPrefix(app.pkg);
  if (/^(android|com\.android)$/.test(pre) || !pre.includes(".")) return false;
  return (app.cert256 || []).some((c) => certPrefixes.get(c)?.has(pre));
}

export function isSideloaded(app, systemPkgs) {
  if (app.system) return false;
  const i = app.installer || "";
  if (STORES.has(i)) return false;
  if (!i || PACKAGE_INSTALLERS.has(i)) return true;
  // Installed by something else that is part of the phone's firmware (OEM
  // setup wizard, carrier agent): not sideloaded. Installed by a normal app
  // (a browser, a file manager, another store): sideloaded.
  return !systemPkgs.has(i);
}

export function installerName(i) {
  return ({
    "com.android.vending": "Google Play",
    "com.sec.android.app.samsungapps": "Galaxy Store",
    "com.google.android.packageinstaller": "APK file",
    "com.android.packageinstaller": "APK file",
    "com.samsung.android.packageinstaller": "APK file",
    "com.miui.packageinstaller": "APK file",
    "com.android.shell": "USB debugging (adb)",
    "com.huawei.appmarket": "AppGallery",
    "com.amazon.venezia": "Amazon Appstore",
  })[i] || (i ? i : "unknown (adb or file)");
}

const has = (perms, list) => list.filter((p) => perms.includes(p));

// ------------------------------------------------------------ analyse

/**
 * snap = {
 *   apps: Map<pkg, app>, accessibility: [comp], listeners: [comp],
 *   policy: {admins, deviceOwner, profileOwner}, installers: [pkg],
 *   playProtect: {verifierEnable, userConsent}, proxy, privateDns,
 *   alwaysOnVpn, root, patch, disabled: Set, hashes: Map<pkg, sha256>,
 *   vt: Map<sha256, result>
 * }
 * iocs = compiled document from /api/threat/iocs
 * Returns { findings: [...], stats }
 */
export function analyse(snap, iocs, now = Date.now()) {
  const findings = new Map();       // key -> finding
  const fam = (i) => iocs.families[i] || { name: "unknown", kind: "spyware" };
  const systemPkgs = new Set([...snap.apps.values()].filter((a) => a.system)
    .map((a) => a.pkg));
  // Certificates the phone's own firmware is signed with (OEM + Google).
  const systemCerts = new Set();
  // And which makers' names go with each of those certificates: a Samsung
  // key signs com.samsung.* / com.sec.* firmware apps, and so on.
  const certPrefixes = new Map();
  for (const a of snap.apps.values()) {
    if (!a.system) continue;
    for (const c of a.cert256 || []) {
      systemCerts.add(c);
      if (!certPrefixes.has(c)) certPrefixes.set(c, new Set());
      certPrefixes.get(c).add(vendorPrefix(a.pkg));
    }
  }

  const accPkgs = new Map(snap.accessibility.map((c) => [c.split("/")[0], c]));
  const lisPkgs = new Map(snap.listeners.map((c) => [c.split("/")[0], c]));
  const admPkgs = new Map(snap.policy.admins.map((c) => [c.split("/")[0], c]));
  const ownerPkg = (snap.policy.deviceOwner || "").split("/")[0];
  const profPkg = (snap.policy.profileOwner || "").split("/")[0];

  const add = (key, base, level, reason) => {
    let f = findings.get(key);
    if (!f) {
      f = { key, level, reasons: [], ...base };
      findings.set(key, f);
    }
    f.level = worse(f.level, level);
    if (!f.reasons.includes(reason)) f.reasons.push(reason);
    return f;
  };

  for (const a of snap.apps.values()) {
    const base = {
      kind: "app", pkg: a.pkg, label: a.label || a.pkg, system: a.system,
      installer: a.installer, sideloaded: isSideloaded(a, systemPkgs),
      apk: a.apk, installed: a.installed,
      admin: admPkgs.get(a.pkg) || "", accessibility: accPkgs.get(a.pkg) || "",
      listener: lisPkgs.get(a.pkg) || "",
      owner: a.pkg === ownerPkg || a.pkg === profPkg,
    };

    // 1. Indicator matches -------------------------------------------------
    const hits = [];
    if (iocs.app[a.pkg] !== undefined) hits.push(["package name", iocs.app[a.pkg]]);
    for (const c of a.cert1 || [])
      if (iocs.cert1[c] !== undefined) hits.push(["signing certificate", iocs.cert1[c]]);
    for (const c of a.cert256 || [])
      if (iocs.cert256[c] !== undefined) hits.push(["signing certificate", iocs.cert256[c]]);
    const h = snap.hashes.get(a.pkg);
    if (h && iocs.sha256[h] !== undefined) hits.push(["APK file hash", iocs.sha256[h]]);
    for (const [how, i] of hits) {
      const fm = fam(i);
      const level = fm.kind === "spyware" ? "CRITICAL"
                  : fm.kind === "stalkerware" ? "HIGH" : "MEDIUM";
      const what = fm.kind === "spyware" ? "mercenary spyware"
                 : fm.kind === "stalkerware" ? "known stalkerware"
                 : "monitoring app (can be used to track someone)";
      const f = add(a.pkg, base, level,
        `Matches ${what} "${fm.name}" by ${how} (${fm.source}).`);
      f.family = f.family || fm.name;
      f.ioc = f.ioc || fm.kind;
      f.matchedBy = [...new Set([...(f.matchedBy || []), how])];
    }

    // System apps beyond indicator matching are the phone's own; heuristics
    // on them are mostly noise. Updated system apps are still the OEM's.
    if (a.system) continue;
    // The phone maker's own add-ons, installed later by one of its apps rather
    // than a store (Samsung's Galaxy Buds / Watch / Ring plugins come from
    // Galaxy Wearable, have no icon and read notifications to pass them on).
    // Signed with the same key as the maker's firmware and named like it:
    // nobody else can do that. Indicator matches above still apply.
    if (makersOwn(a, certPrefixes)) continue;
    const perms = a.perms || [];
    const sms = has(perms, SMS), loc = has(perms, LOCATION),
          mic = has(perms, MIC), calls = has(perms, CALLS), cam = has(perms, CAMERA);

    // 2. Heuristics ---------------------------------------------------------
    if (base.sideloaded && (base.accessibility || base.admin)) {
      add(a.pkg, base, "HIGH",
        `Installed outside an app store (${installerName(a.installer)}) and ` +
        `holds ${[base.accessibility && "accessibility access (can read the " +
        "screen and every keystroke)", base.admin && "device admin (blocks " +
        "its own removal)"].filter(Boolean).join(" and ")}.`);
    }
    if (base.sideloaded && base.listener) {
      add(a.pkg, base, "MEDIUM",
        `Installed outside an app store and can read every notification ` +
        `(messages, codes).`);
    }
    if (base.owner) {
      add(a.pkg, base, base.sideloaded ? "HIGH" : "MEDIUM",
        "Is the device/profile owner: it manages this phone. Fine for a work " +
        "phone the customer knows about; otherwise it can see and control a lot.");
    }
    const spyPerms = [...sms, ...loc, ...mic, ...calls];
    if (!a.launcher && (spyPerms.length || base.listener)) {
      add(a.pkg, base, "MEDIUM",
        "Has no icon in the app drawer but can " + [
          sms.length && "read SMS", loc.length && "track location",
          mic.length && "record audio", calls.length && "read call logs",
          base.listener && "read notifications",
        ].filter(Boolean).join(", ") + ".");
    }
    const ownCert = (a.cert256 || []).some((c) => systemCerts.has(c));
    // Only with a real label: in the pm/dumpsys fallback there are no labels
    // (or certificates), and every app would look "generic".
    if (a.source !== "pm" && looksGeneric(a.label, a.pkg) && !ownCert) {
      add(a.pkg, base, "MEDIUM",
        `Uses a generic system-style name ("${a.label || a.pkg}") but isn't ` +
        "signed by the phone maker or Google.");
    }
    if (base.sideloaded && cam.length && mic.length && loc.length && sms.length) {
      add(a.pkg, base, "MEDIUM",
        "Installed outside an app store with camera, microphone, location " +
        "and SMS all granted.");
    }

    // VirusTotal verdict for anything we hashed.
    const v = h && snap.vt?.get(h);
    if (v && v.status === "found") {
      const n = v.malicious || 0;
      const label = v.label ? ` (${v.label})` : "";
      if (n >= 5)
        add(a.pkg, base, "HIGH",
            `VirusTotal: ${n} of ${v.engines} engines flag this APK${label}.`);
      else if (n >= 1)
        add(a.pkg, base, "MEDIUM",
            `VirusTotal: ${n} of ${v.engines} engine${n === 1 ? "" : "s"} ` +
            `flag this APK${label}. A low count is often a false alarm.`);
    }

    // 3. Access review (INFO): everything with powerful access, so the tech
    // can confirm each one with the customer. Not removed by default.
    if (!findings.has(a.pkg)) {
      const powers = [
        base.accessibility && "accessibility (reads the screen)",
        base.listener && "notification access",
        base.admin && "device admin",
      ].filter(Boolean);
      if (powers.length)
        add(a.pkg, base, "INFO", `Has ${powers.join(", ")}. Check the ` +
            "customer knows this app and uses it.");
    }
  }

  // Components granted to apps that no longer exist (left behind) are fine;
  // components naming a package we can't see at all are odd, though.
  for (const [pkg, comp] of [...accPkgs, ...lisPkgs]) {
    if (!snap.apps.has(pkg)) {
      add(`ghost:${pkg}`, { kind: "device", pkg, label: comp }, "INFO",
          "A permission grant points at an app that isn't installed. Harmless " +
          "leftover, but worth clearing.");
    }
  }

  // 4. Device-wide ----------------------------------------------------------
  const dev = (key, level, label, reason, extra = {}) =>
    add(key, { kind: "device", label, ...extra }, level, reason);
  const pp = snap.playProtect || {};
  if (pp.verifierEnable === "0" || pp.userConsent === "-1")
    dev("playprotect", "INFO", "Play Protect is off",
        "Google Play Protect app scanning is switched off. Turn it back on: " +
        "Play Store → profile → Play Protect → Settings.");
  const inst = (snap.installers || []).filter((p) => {
    const a = snap.apps.get(p);
    return a && !a.system && !STORES.has(p);
  });
  if (inst.length)
    dev("unknownsources", "INFO", "Apps allowed to install other apps",
        `${inst.map((p) => snap.apps.get(p)?.label || p).join(", ")} ` +
        `${inst.length === 1 ? "is" : "are"} allowed to install apps from ` +
        "outside the store. Turn off unless the customer needs it.",
        { pkgs: inst });
  if (snap.proxy && !/^(null|:0|)$/.test(snap.proxy.trim()))
    dev("proxy", "MEDIUM", "Network proxy set",
        `All web traffic is sent through a proxy (${snap.proxy.trim()}). ` +
        "Someone can read or change it there. Remove unless it's a work setting.",
        { proxy: snap.proxy.trim() });
  if (snap.alwaysOnVpn && !/^(null|)$/.test(snap.alwaysOnVpn.trim()))
    dev("vpn", "INFO", "Always-on VPN",
        `Traffic always goes through the VPN app ${snap.alwaysOnVpn.trim()}. ` +
        "Check the customer set this up.");
  if (snap.root)
    dev("root", "MEDIUM", "Phone is rooted",
        `A root tool is present (${snap.root}). Root lets spyware hide from ` +
        "every app-level check, including this one.");
  if (snap.patch) {
    const age = (now - Date.parse(snap.patch)) / 86400000;
    if (age > 365)
      dev("patch", "INFO", "Old security patch",
          `Security patch ${snap.patch} is over a year old. Install updates, or ` +
          "consider that this phone no longer gets them.");
  }

  const list = [...findings.values()].sort((x, y) =>
    levelRank(y.level) - levelRank(x.level) ||
    (x.label || "").localeCompare(y.label || ""));
  const userApps = [...snap.apps.values()].filter((a) => !a.system).length;
  return {
    findings: list,
    stats: {
      apps: snap.apps.size, userApps,
      sideloaded: [...snap.apps.values()].filter((a) => isSideloaded(a, systemPkgs)).length,
      hashed: snap.hashes.size,
      certs: [...snap.apps.values()].filter((a) => (a.cert1 || []).length).length,
      counts: Object.fromEntries(LEVELS.map((l) =>
        [l, list.filter((f) => f.level === l).length])),
    },
  };
}

// Which findings get hashed (and sent to VirusTotal): every sideloaded app,
// plus anything the first pass flagged MEDIUM or worse.
export function hashTargets(snap, first) {
  const systemPkgs = new Set([...snap.apps.values()].filter((a) => a.system)
    .map((a) => a.pkg));
  const want = new Set();
  for (const a of snap.apps.values())
    if (isSideloaded(a, systemPkgs) && a.apk) want.add(a.pkg);
  for (const f of first?.findings || [])
    if (f.kind === "app" && levelRank(f.level) >= levelRank("MEDIUM") &&
        snap.apps.get(f.pkg)?.apk) want.add(f.pkg);
  return [...want];
}

// What "Clean selected" pre-ticks: HIGH, never CRITICAL (hands off), never
// system apps' uninstall (they get disabled instead), MEDIUM left unticked.
export const preTicked = (f) => f.kind === "app" && f.level === "HIGH";
// Device settings with a fix over adb (see deviceFix in ui.js).
export const FIXABLE_SETTINGS = new Set(["unknownsources", "proxy"]);
export const cleanable = (f) => f.level !== "CRITICAL" &&
  (f.kind === "app" || FIXABLE_SETTINGS.has(f.key)) && !f.key.startsWith("ghost:");

// The one-line verdict, worded so nobody over-promises.
export function verdict(result, when = new Date()) {
  const c = result.stats.counts;
  const date = when.toLocaleDateString("en-AU",
    { day: "numeric", month: "long", year: "numeric" });
  if (c.CRITICAL)
    return { level: "CRITICAL", text: "Possible mercenary spyware found. Do not " +
      "clean or reset this phone; refer the customer to an expert service." };
  if (c.HIGH)
    return { level: "HIGH", text: `${c.HIGH} high-risk item${c.HIGH === 1 ? "" : "s"} ` +
      "found. Read the safety note before removing anything." };
  if (c.MEDIUM)
    return { level: "MEDIUM", text: "No known stalkerware or spyware indicators " +
      `were found as of ${date}, but ${c.MEDIUM} item${c.MEDIUM === 1 ? "" : "s"} ` +
      "look unusual. Check them with the customer." };
  return { level: "CLEAN", text: "No known stalkerware or spyware indicators " +
    `were found as of ${date}. This does not guarantee the device is free of ` +
    "all threats." };
}
