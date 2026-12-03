// Security check UI (/security): the Android threat scan (over the page's
// adb connection) and the iPhone check (through the SOS iOS Helper).

import {
  analyse, preTicked, cleanable, verdict, LEVELS, levelRank,
} from "./engine.js";
import { scan, remediate } from "./android.js";
import * as ios from "./ios.js";
import {
  buildReport, downloadReport, printReport, reportName, actionFor,
  CHECKLISTS, LIMITS,
} from "./report.js";

const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) if (k != null && k !== false) n.append(k);
  return n;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SEEN_KEY = "sos-ios-helper-seen";

// One scan's worth of state. Sets are keyed by finding.key.
const ts = {
  iocs: null, snap: null, result: null, findings: [],
  picked: new Set(), ack: new Set(), removed: new Set(), seen: new Set(),
  cleaned: new Map(),     // key -> finding as it was when removed
  steps: new Map(),       // key -> remediation step log
  actions: [], running: false, gen: 0, vtNote: "", when: null,
};
const io = {
  status: null, result: null, deep: null, job: "", pairing: false,
  poll: null, ack: new Set(), when: null,
};

let ctx = null;

// ------------------------------------------------------------ indicators

async function loadIocs() {
  if (ts.iocs) return ts.iocs;
  const res = await fetch("api/threat/iocs");
  if (!res.ok) throw new Error("Couldn't load the stalkerware and spyware lists " +
                               `(server said ${res.status}).`);
  ts.iocs = await res.json();
  const ok = ts.iocs.sources.filter((s) => s.ok);
  const fam = ts.iocs.families;
  const n = (k) => fam.filter((f) => f.kind === k).length;
  $("#ts-intel").textContent =
    `Lists: ${n("stalkerware")} stalkerware families, ${n("spyware")} ` +
    `mercenary-spyware sets and ${n("watchware")} monitoring apps from ` +
    `${ok.length} sources (Echap, Amnesty, Citizen Lab and others via MVT), ` +
    `updated ${new Date(ts.iocs.built).toLocaleDateString("en-AU",
      { day: "numeric", month: "short", year: "numeric" })}.`;
  return ts.iocs;
}

// ------------------------------------------------------------ rendering

function progress(id, text, pct) {
  $(`#${id}-progress`)?.removeAttribute("hidden");
  const t = $(`#${id}-ptext`);
  if (t) t.textContent = text;
  if (pct != null) $(`#${id}-pbar`).style.width = `${Math.max(2, Math.min(100, pct))}%`;
}

function isIoc(f) {
  return f.ioc === "stalkerware" || f.ioc === "spyware";
}

// Shared by Android and iPhone. opts: {platform, picked?, ack, removed?,
// steps?, onPick?, onAck?, onRetry?, showInfo, locked}
function findingRows(findings, opts) {
  const rows = [];
  for (const f of findings) {
    if (!opts.showInfo && f.level === "INFO" && !opts.removed?.has(f.key)) continue;
    const removed = !!opts.removed?.has(f.key);
    const acked = opts.ack.has(f.key);
    const box = el("input", { type: "checkbox" });
    const canPick = opts.picked && !opts.locked && !removed && cleanable(f);
    box.disabled = !canPick;
    box.checked = canPick && opts.picked.has(f.key);
    box.title = canPick ? "Tick to remove" : removed ? "Removed"
      : f.level === "CRITICAL" ? "Hands off: refer to an expert" : "";
    if (!opts.picked) box.style.visibility = "hidden";
    box.addEventListener("change", () => opts.onPick(f, box.checked));

    const what = el("div", { className: "what" },
      el("div", { className: "name" }, f.label || f.pkg || f.key),
      f.pkg && f.pkg !== f.label ? el("div", { className: "pkg" }, f.pkg) : null,
      el("ul", {}, ...f.reasons.map((r) => el("li", {}, r))));

    const act = el("div", { className: "act" });
    if (removed) act.append(el("span", { className: "tag ok" }, "removed"));
    else act.append(el("div", {}, actionFor(f, opts.platform)));
    if (f.family) act.append(el("span", { className: "tag bad" }, f.family));
    if (f.installer !== undefined && f.kind === "app" && opts.platform === "android")
      act.append(el("span", { className: "tag" },
        f.sideloaded ? "outside app store" : "from an app store"));
    if (!removed && !isIoc(f) && f.level !== "CRITICAL") {
      const b = el("button", { className: "small", type: "button" },
        acked ? "✓ Kept" : f.kind === "device" ? "Leave as is" : "Customer's own");
      b.title = "The customer recognises this and wants to keep it";
      b.addEventListener("click", () => opts.onAck(f));
      act.append(b);
    }
    const log = opts.steps?.get(f.key);
    if (log) {
      act.append(el("ul", { className: "steplog" }, ...log.steps.map((s) =>
        el("li", { className: s.ok ? "ok" : "bad" },
           `${s.ok ? "✓" : "✗"} ${s.step}${s.detail ? `: ${s.detail}` : ""}`))));
      if (log.needsManualAdmin && !removed) {
        const r = el("button", { className: "small danger", type: "button" }, "Retry");
        r.addEventListener("click", () => opts.onRetry(f));
        act.append(r);
      }
    }
    rows.push(el("div", {
      className: `frow${removed ? " done" : ""}${acked ? " ack" : ""}`,
    }, box, el("span", { className: `lv ${f.level}` }, f.level), what, act));
  }
  return rows.length ? rows
    : [el("p", { className: "empty" }, "Nothing flagged.")];
}

function countActive(findings, ack, removed) {
  const counts = Object.fromEntries(LEVELS.map((l) => [l, 0]));
  for (const f of findings) {
    if (removed?.has(f.key)) continue;
    if (ack.has(f.key) && !isIoc(f) && f.level !== "CRITICAL") continue;
    counts[f.level]++;
  }
  return counts;
}

function verdictFor(findings, ack, removed, when) {
  const counts = countActive(findings, ack, removed);
  const v = verdict({ stats: { counts } }, when);
  const gone = removed ? findings.filter((f) => removed.has(f.key)) : [];
  const goneBad = gone.filter((f) => levelRank(f.level) >= levelRank("HIGH"));
  const nAck = findings.filter((f) => ack.has(f.key) && !removed?.has(f.key)).length;
  // Something real was found and removed: don't say "none were found".
  if (goneBad.length && !counts.CRITICAL && !counts.HIGH) {
    const date = (when || new Date()).toLocaleDateString("en-AU",
      { day: "numeric", month: "long", year: "numeric" });
    const n = goneBad.length;
    v.text = `${n} high-risk item${n === 1 ? " was" : "s were"} found and removed ` +
      `(${goneBad.map((f) => f.label).join(", ")}). A re-scan found no remaining ` +
      `known stalkerware or spyware indicators as of ${date}` +
      (counts.MEDIUM ? `, but ${counts.MEDIUM} item${counts.MEDIUM === 1 ? "" : "s"} ` +
        "still look unusual. Check them with the customer."
        : ". This does not guarantee the device is free of all threats.");
    v.level = counts.MEDIUM ? "MEDIUM" : "CLEAN";
  }
  const extra = [gone.length > goneBad.length &&
                   `${gone.length - goneBad.length} other item(s) removed`,
                 nAck && `${nAck} kept as the customer's own`].filter(Boolean);
  if (extra.length) v.text += ` (${extra.join("; ")}.)`;
  return v;
}

function showVerdict(id, v) {
  const box = $(id);
  box.hidden = false;
  box.className = `verdict ${v.level}`;
  box.textContent = v.text;
}

// ------------------------------------------------------------ android

function allFindings() {
  // Current scan, plus anything removed earlier that the re-scan no longer sees.
  const keys = new Set(ts.findings.map((f) => f.key));
  return [...ts.findings, ...[...ts.cleaned.values()].filter((f) => !keys.has(f.key))]
    .sort((x, y) => levelRank(y.level) - levelRank(x.level) ||
                    (x.label || "").localeCompare(y.label || ""));
}

function hasCritical() {
  return ts.findings.some((f) => f.level === "CRITICAL");
}

function renderThreat() {
  if (!ts.result) return;
  const list = allFindings();
  const crit = hasCritical();
  $("#ts-results").hidden = false;
  $("#ts-after").hidden = false;
  $("#ts-critical").hidden = !crit;
  $("#ts-n").textContent = list.filter((f) => !ts.removed.has(f.key)).length;
  showVerdict("#ts-verdict", verdictFor(list, ts.ack, ts.removed, ts.when));
  $("#ts-table").replaceChildren(...findingRows(list, {
    platform: "android", picked: ts.picked, ack: ts.ack, removed: ts.removed,
    steps: ts.steps, locked: crit || ts.running,
    showInfo: $("#ts-showinfo").checked,
    onPick: (f, on) => { on ? ts.picked.add(f.key) : ts.picked.delete(f.key); renderThreat(); },
    onAck: (f) => {
      ts.ack.has(f.key) ? ts.ack.delete(f.key) : ts.ack.add(f.key);
      if (ts.ack.has(f.key)) ts.picked.delete(f.key);
      renderThreat();
    },
    onRetry: (f) => cleanList([f]),
  }));
  const n = [...ts.picked].filter((k) => !ts.removed.has(k)).length;
  const btn = $("#ts-clean");
  btn.disabled = crit || ts.running || !n || !ctx.state.adb;
  btn.textContent = crit ? "Cleaning disabled (spyware)"
    : n ? `Clean ${n} selected` : "Clean selected";
  $("#ts-rescan").disabled = ts.running || !ctx.state.adb;
  $("#ts-vt").textContent = ts.vtNote;

  const s = ts.result.stats;
  const checked = [
    `${s.apps} apps (${s.userApps} installed by the user)` +
      (ts.snap.helperOk ? ", with signing certificates and granted permissions."
       : ". Signing certificates couldn't be read on this phone, so apps were " +
         "matched by package name and permissions only."),
    "Package names and signing certificates against the stalkerware, " +
      "monitoring-app and mercenary-spyware lists.",
    `APK fingerprints (SHA-256) of ${s.hashed} app${s.hashed === 1 ? "" : "s"} ` +
      "installed outside an app store or flagged, against the same lists" +
      (ts.snap.vt.size ? " and VirusTotal." : "."),
    "Accessibility services, notification access, device admins and device/profile owner.",
    "Apps installed outside an app store, apps with no icon, apps posing as system apps.",
    "Play Protect, apps allowed to install apps, proxy, always-on VPN, root and security patch.",
  ];
  ts.checked = checked;
  $("#ts-checked").replaceChildren(...checked.map((c) => el("li", {}, c)));
  $("#ts-limits").replaceChildren(...LIMITS.android.map((c) => el("li", {}, "Limit: " + c)));
  $("#ts-checklist").replaceChildren(...CHECKLISTS.android.map((c) =>
    el("li", {}, el("label", { className: "opt" }, el("input", { type: "checkbox" }), c))));
  $("#ts-log").replaceChildren(...(ts.actions.length ? ts.actions.map((a) =>
    el("li", {}, `${new Date(a.when).toLocaleTimeString()} ${a.ok ? "✓" : "✗"} ` +
                 `${a.label}${a.detail ? ` — ${a.detail}` : ""}`))
    : [el("li", {}, "None yet.")]));
}

function setFindings(result) {
  ts.result = result;
  ts.findings = result.findings;
  for (const f of ts.findings) {
    if (!ts.seen.has(f.key) && preTicked(f) && !ts.ack.has(f.key)) ts.picked.add(f.key);
    ts.seen.add(f.key);
    // Back after being removed? Then it isn't removed.
    if (ts.removed.has(f.key)) { ts.removed.delete(f.key); ts.cleaned.delete(f.key); }
  }
  for (const k of [...ts.picked])
    if (!ts.findings.some((f) => f.key === k)) ts.picked.delete(k);
}

async function runScan() {
  if (ts.running || !ctx.state.adb) return;
  ts.running = true;
  const gen = ++ts.gen;
  $("#ts-verdict").hidden = true;
  renderThreat();
  try {
    progress("ts", "Loading the stalkerware and spyware lists…", 3);
    const iocs = await loadIocs();
    let step = 5;
    const tick = (text) => progress("ts", text, (step = Math.min(92, step + 3)));
    await ctx.pushHelper();
    let out;
    try {
      out = await scan(ctx.sh, (off, n) => ctx.sh(
        `CLASSPATH=${ctx.HELPER} app_process / AppList --threat ${off} ${n}`),
        iocs, tick);
    } finally {
      ctx.sh(`rm -f ${ctx.HELPER}`).catch(() => {});
    }
    if (gen !== ts.gen) return;
    ts.snap = out.snap;
    ts.when = new Date();
    setFindings(out.result);
    progress("ts", "Done.", 100);
    $("#ts-progress").hidden = true;
    ctx.track("scan");
    ts.running = false;
    renderThreat();
    vtPass(gen);
  } catch (e) {
    console.error(e);
    progress("ts", `Scan failed: ${e?.message || e}`, 0);
  } finally {
    if (gen === ts.gen) ts.running = false;
    renderThreat();
  }
}

// VirusTotal lookups for the hashed APKs, through our server (it holds the
// key and paces requests for the free tier). Only hashes are sent.
async function vtPass(gen) {
  const hashes = [...ts.snap.hashes.entries()];
  if (!hashes.length) return;
  let done = 0;
  for (const [pkg, h] of hashes) {
    for (;;) {
      if (gen !== ts.gen) return;
      let r;
      try {
        r = await (await fetch(`api/threat/vt?sha256=${h}&client=${ctx.clientId()}`)).json();
      } catch { ts.vtNote = "VirusTotal unreachable."; renderThreat(); return; }
      if (r.enabled === false) { ts.vtNote = ""; renderThreat(); return; }
      if (r.status === "wait") {
        ts.vtNote = `VirusTotal: checked ${done} of ${hashes.length}, waiting ` +
                    `${r.retry_after}s (free-tier limit)…`;
        renderThreat();
        await sleep(r.retry_after * 1000);
        continue;
      }
      if (r.status === "limit" || r.status === "error") {
        ts.vtNote = `VirusTotal: ${r.error || "daily limit reached"}; ` +
                    `${done} of ${hashes.length} checked.`;
        renderThreat();
        return;
      }
      ts.snap.vt.set(h, r);
      break;
    }
    done++;
    ts.vtNote = `VirusTotal: checked ${done} of ${hashes.length}.`;
    setFindings(analyse(ts.snap, ts.iocs, ts.when?.getTime()));
    renderThreat();
  }
  const bad = [...ts.snap.vt.values()].filter((v) => v.malicious > 0).length;
  ts.vtNote = `VirusTotal: ${hashes.length} app fingerprint${hashes.length === 1 ? "" : "s"} ` +
              `checked, ${bad ? `${bad} flagged` : "none flagged"}.`;
  renderThreat();
}

// --- cleaning

let pendingClean = [];

function askClean() {
  if (hasCritical()) return;
  const list = allFindings().filter((f) => ts.picked.has(f.key) && !ts.removed.has(f.key));
  if (!list.length) return;
  pendingClean = list;
  $("#safety-n").textContent = list.length;
  $("#safety-list").textContent = list.map((f) => f.label).join(", ");
  $("#safety").showModal();
}

async function deviceFix(f) {
  const steps = [];
  if (f.key === "unknownsources") {
    for (const p of f.pkgs || []) {
      await ctx.sh(`appops set ${p} REQUEST_INSTALL_PACKAGES deny`).catch(() => {});
      steps.push({ step: `Stop ${p} installing apps`, ok: true });
    }
    return { ok: true, how: "turned off", steps };
  }
  if (f.key === "proxy") {
    await ctx.sh("settings put global http_proxy :0").catch(() => {});
    const now = (await ctx.sh("settings get global http_proxy").catch(() => "")).trim();
    const ok = /^(null|:0|)$/.test(now);
    steps.push({ step: "Remove proxy", ok, detail: ok ? "" : `still ${now}` });
    return { ok, how: "removed", steps };
  }
  return { ok: false, steps: [{ step: "Fix", ok: false, detail: "do this on the phone" }] };
}

async function cleanList(list) {
  if (ts.running || !ctx.state.adb) return;
  ts.running = true;
  renderThreat();
  for (const [i, f] of list.entries()) {
    progress("ts", `Cleaning ${i + 1} of ${list.length}: ${f.label}…`,
             (i / list.length) * 100);
    let r;
    try {
      r = f.kind === "app" ? await remediate(ctx.sh, f) : await deviceFix(f);
    } catch (e) {
      r = { ok: false, steps: [{ step: "Clean", ok: false, detail: e?.message || String(e) }] };
    }
    ts.steps.set(f.key, r);
    if (r.ok) {
      ts.removed.add(f.key);
      ts.cleaned.set(f.key, f);
      ts.picked.delete(f.key);
    }
    ts.actions.push({
      when: Date.now(), ok: r.ok,
      label: `${r.ok ? (r.how === "disabled" ? "Disabled" : "Removed") : "Could not remove"} ${f.label}`,
      detail: r.ok ? (f.pkg || "") : r.steps.filter((s) => !s.ok).map((s) => s.detail).join("; "),
    });
    renderThreat();
  }
  $("#ts-progress").hidden = true;
  ctx.track("clean");
  ts.running = false;
  // Spec step 5: re-scan to confirm.
  await runScan();
}

// ------------------------------------------------------------ report

function androidReport() {
  const p = ctx.phoneInfo();
  return buildReport({
    platform: "android", when: ts.when || new Date(),
    device: { model: `${p.maker} ${p.model}`.trim(), os: p.release,
              patch: ts.snap?.patch, serial: p.serial },
    verdict: verdictFor(allFindings(), ts.ack, ts.removed, ts.when),
    findings: allFindings(), checked: ts.checked || [], actions: ts.actions,
    indicators: ts.iocs, ack: ts.ack, removed: ts.removed,
  });
}

function iosReport() {
  const d = io.result?.device || {};
  const list = iosFindings();
  return buildReport({
    platform: "ios", when: io.when || new Date(),
    device: { model: d.marketing || d.model, name: d.name, os: d.ios,
              serial: d.serial },
    verdict: verdictFor(list, io.ack, null, io.when),
    findings: list, checked: [...(io.result?.checked || []),
      ...(io.deep ? ["Deep scan: encrypted backup checked with MVT " +
                     "(Mobile Verification Toolkit) against its latest indicators."] : [])],
    actions: [], indicators: ts.iocs, ack: io.ack,
    deep: io.deep ? { text: io.deep.matches ? `${io.deep.matches} indicator match(es) — see findings.`
                                            : "No indicator matches in the backup." } : null,
  });
}

// ------------------------------------------------------------ iPhone

function iosFindings() {
  return [...(io.result?.findings || []), ...(io.deep?.findings || [])]
    .sort((x, y) => levelRank(y.level) - levelRank(x.level));
}

function markSeen() {
  try { localStorage.setItem(SEEN_KEY, "1"); } catch { /* ignore */ }
}
function wasSeen() {
  try { return localStorage.getItem(SEEN_KEY) === "1"; } catch { return false; }
}

async function refreshBadge() {
  const s = await ios.status();
  io.status = s;
  $("#ios-badge").hidden = !s;
  if (s) markSeen();
  const usb = await ios.iphoneOnUsb();
  const iphone = (s?.devices?.length || 0) > 0 || usb;
  const banner = $("#ios-banner");
  const onIos = ctx.state.view === "ios";
  banner.hidden = !iphone || onIos;
  if (iphone && !onIos) {
    $("#ios-banner-text").textContent = s
      ? "iPhone detected. The iOS helper is ready to scan it."
      : "iPhone detected. Install the SOS iOS Helper to scan it.";
    $("#ios-banner-go").textContent = s ? "Scan iPhone" : "Get the helper";
  }
  return s;
}

function startPolling(ms) {
  if (io.poll) clearInterval(io.poll);
  io.poll = setInterval(() => {
    if (ctx.state.view === "ios") refreshIos();
    else refreshBadge();
  }, ms);
}

async function refreshIos() {
  const s = await refreshBadge();
  $("#ios-hstate").textContent = s ? `running · v${s.version}` : "not found";
  $("#ios-hstate").className = `tag ${s ? "ok" : "bad"}`;
  $("#ios-missing").hidden = !!s;
  $("#ios-outdated").hidden = !s?.outdated;
  $("#ios-device").hidden = !s;
  if (!s) return;
  const d = s.device;
  const ask = $("#ios-ask");
  $("#ios-dtext").textContent = d
    ? `${d.name || "iPhone"} · ${d.model || ""} · iOS ${d.ios || "?"}`
    : "Plug the iPhone into this computer with a cable.";
  const ready = s.state === "ready" && !s.outdated;
  $("#ios-quick").disabled = !ready || s.busy;
  $("#ios-deep").disabled = !ready || s.busy || !!io.job;
  ask.hidden = ready || !d;
  if (d && !ready) {
    ask.textContent = {
      trust: "Unlock the iPhone and tap Trust, then enter its passcode.",
      locked: "Unlock the iPhone (enter its passcode).",
      denied: "Trust was declined. Unplug the iPhone, plug it back in and tap Trust.",
      tool: s.message,
    }[s.state] || s.message;
    // Keep asking until the customer taps Trust (spec: retry pairing).
    if ((s.state === "trust" || s.state === "locked") && !io.pairing) {
      io.pairing = true;
      ios.pair(d.udid).catch(() => {}).finally(() => { io.pairing = false; });
    }
  } else if (!d && s.state === "tool") {
    ask.hidden = false;
    ask.textContent = s.message;
  }
}

function renderIos() {
  const list = iosFindings();
  const any = !!io.result;
  $("#ios-results").hidden = !any;
  $("#ios-after").hidden = !any;
  $("#ios-critical").hidden = !list.some((f) => f.level === "CRITICAL");
  $("#ios-safety").hidden = !list.some((f) => f.level === "HIGH" && !io.ack.has(f.key));
  if (!any) return;
  showVerdict("#ios-verdict", verdictFor(list, io.ack, null, io.when));
  $("#ios-n").textContent = list.length;
  $("#ios-table").replaceChildren(...findingRows(list, {
    platform: "ios", ack: io.ack, showInfo: true,
    onAck: (f) => { io.ack.has(f.key) ? io.ack.delete(f.key) : io.ack.add(f.key); renderIos(); },
  }));
  $("#ios-checklist").replaceChildren(...CHECKLISTS.ios.map((c) =>
    el("li", {}, el("label", { className: "opt" }, el("input", { type: "checkbox" }), c))));
}

async function iosQuick() {
  const s = io.status;
  if (!s?.device) return;
  const btn = $("#ios-quick");
  btn.disabled = true;
  btn.textContent = "Scanning…";
  try {
    let iocs = null;
    try { iocs = await loadIocs(); } catch { /* scan still runs without */ }
    io.result = await ios.quickScan(s.device.udid, iocs);
    io.when = new Date();
    ctx.track("ios");
    renderIos();
  } catch (e) {
    const ask = $("#ios-ask");
    ask.hidden = false;
    ask.textContent = `Quick scan failed: ${e?.message || e}`;
  } finally {
    btn.textContent = "Quick scan";
    btn.disabled = false;
  }
}

async function iosDeep(password = "") {
  const s = io.status;
  if (!s?.device) return;
  $("#ios-deepcard").hidden = false;
  $("#ios-pw").hidden = true;
  $("#ios-cancel").hidden = false;
  try {
    const { job } = await ios.startDeep(s.device.udid, password);
    io.job = job;
  } catch (e) {
    progress("ios", `Couldn't start: ${e?.message || e}`, 0);
    return;
  }
  while (io.job) {
    await sleep(2000);
    let j;
    try { j = await ios.job(io.job); } catch { continue; }
    progress("ios", [j.stage, j.ask, j.message].filter(Boolean).join(" — "), j.progress);
    if (j.state === "running") continue;
    io.job = "";
    $("#ios-cancel").hidden = true;
    if (j.state === "needs_password") {
      $("#ios-pw").hidden = false;
      progress("ios", j.message, 2);
    } else if (j.state === "done") {
      io.deep = j.result;
      io.when = new Date();
      if (!io.result) io.result = { findings: [], device: s.device, checked: [] };
      const took = j.elapsed >= 90 ? `${Math.round(j.elapsed / 60)} min` : `${Math.max(1, Math.round(j.elapsed || 0))} s`;
      progress("ios", `Deep scan finished in ${took}.` + (j.message ? ` ${j.message}` : ""), 100);
      renderIos();
    } else {
      progress("ios", `Deep scan ${j.state}: ${j.message}`, 0);
    }
  }
}

// ------------------------------------------------------------ wiring

export function openThreat() {
  ctx.state.view = "threat";
  ctx.showStep("threat");
  ctx.renderBar();
  window.scrollTo(0, 0);
  loadIocs().catch((e) => { $("#ts-intel").textContent = e.message; });
  if (!ts.result && !ts.running) runScan();
  else renderThreat();
}

export function openIos() {
  ctx.state.view = "ios";
  ctx.showStep("ios");
  ctx.renderBar();
  $("#ios-banner").hidden = true;
  window.scrollTo(0, 0);
  refreshIos();
  startPolling(3000);
  renderIos();
}

function back() {
  ctx.state.view = "main";
  if (ctx.state.adb) ctx.showStep("main");
  else ctx.showStep("connect");
  ctx.renderBar();
  startPolling(8000);
  refreshBadge();
}

export function onPhoneConnected() {
  if (!ctx) return; // not initialised yet
  // A different phone means a different scan.
  Object.assign(ts, { snap: null, result: null, findings: [], gen: ts.gen + 1,
    running: false, vtNote: "", when: null, actions: [] });
  for (const k of ["picked", "ack", "removed", "seen"]) ts[k] = new Set();
  ts.cleaned = new Map();
  ts.steps = new Map();
  $("#ts-results").hidden = $("#ts-after").hidden = $("#ts-critical").hidden = true;
  $("#ts-verdict").hidden = true;
}

export function onPhoneDisconnected() {
  if (!ctx) return;
  ts.gen++;
  ts.running = false;
  if (ctx.state.view === "threat") {
    progress("ts", "Phone unplugged. Plug it back in to scan again.", 0);
    renderThreat();
  }
}

export function initThreat(context) {
  ctx = context;
  $("#ts-open")?.addEventListener("click", openThreat);
  $("#ts-back").addEventListener("click", back);
  $("#ts-rescan").addEventListener("click", runScan);
  $("#ts-clean").addEventListener("click", askClean);
  $("#ts-showinfo").addEventListener("change", renderThreat);
  const model = () => ctx.phoneInfo().model;
  $("#ts-download").addEventListener("click", () =>
    downloadReport(androidReport(), reportName(model(), ts.when || new Date())));
  $("#ts-print").addEventListener("click", () => printReport(androidReport()));

  $("#safety-report").addEventListener("click", () =>
    downloadReport(androidReport(), reportName(model(), ts.when || new Date())));
  $("#safety-skip").addEventListener("click", () => {
    $("#safety").close();
    ts.actions.push({ when: Date.now(), ok: false,
      label: "Cleaning skipped at the safety check", detail: "" });
    renderThreat();
  });
  $("#safety-go").addEventListener("click", () => {
    $("#safety").close();
    const list = pendingClean;
    pendingClean = [];
    cleanList(list);
  });

  $("#ios-open")?.addEventListener("click", openIos);
  $("#ios-banner-go").addEventListener("click", openIos);
  $("#ios-back").addEventListener("click", back);
  $("#ios-dl").href = ios.DOWNLOAD_URL;
  $("#ios-update").href = ios.DOWNLOAD_URL;
  $("#ios-dl-mac").href = ios.DOWNLOAD_MAC_URL;
  $("#ios-look").addEventListener("click", async () => {
    await ios.lookForIphone();
    refreshIos();
  });
  $("#ios-quick").addEventListener("click", iosQuick);
  $("#ios-deep").addEventListener("click", () => iosDeep());
  $("#ios-pwgo").addEventListener("click", () => {
    const pw = $("#ios-pwin").value;
    $("#ios-pwin").value = "";
    if (pw) iosDeep(pw);
  });
  $("#ios-cancel").addEventListener("click", async () => {
    if (io.job) await ios.cancelJob(io.job).catch(() => {});
  });
  const iosName = () => io.result?.device?.model || "iphone";
  $("#ios-download").addEventListener("click", () =>
    downloadReport(iosReport(), reportName(iosName(), io.when || new Date())));
  $("#ios-print").addEventListener("click", () => printReport(iosReport()));

  // Only reach for 127.0.0.1 on computers that have used the helper before,
  // or when an iPhone is plugged in: on any other visitor's PC, Chrome would
  // otherwise ask them about "local network access" for nothing.
  const go = () => { refreshBadge(); startPolling(8000); };
  if (wasSeen()) go();
  else ios.iphoneOnUsb().then((yes) => { if (yes) go(); });
  navigator.usb?.addEventListener("connect", (e) => {
    if (e.device?.vendorId === ios.APPLE_VENDOR) go();
    else if (wasSeen()) refreshBadge();
  });
}
