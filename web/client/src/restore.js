// adbust "reset a locked iPhone" (/restore): drives the SOS iOS Helper to
// reinstall iOS keeping data (passcode known) or erase it. All the work is in
// the helper; this is the bench UI.

import {
  authed, call, DOWNLOAD_MAC_URL, DOWNLOAD_URL, versionLess,
} from "./threat/ios.js";
import { fillMakes, renderAndroid } from "./androidreset.js";

const MIN = "1.3.0";                 // firmware restore landed in the helper here
const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MB = (n) => `${Math.round((n || 0) / 1048576)} MB`;

const S = { platform: null, helper: null, dev: null, fw: null, mode: null, job: null, poll: null };

function step(name) {
  for (const n of document.querySelectorAll("[data-step]"))
    n.hidden = !n.dataset.step.split(" ").includes(name);
}

const firmware = (udid) => authed(`/ios/firmware?udid=${encodeURIComponent(udid || "")}`, { timeout: 30000 });
const startRestore = (udid, mode) =>
  authed("/ios/restore", { method: "POST", body: { udid, mode }, timeout: 30000 });
const getJob = (id) => authed(`/ios/job/${id}`, { timeout: 15000 });
const cancelJob = (id) => authed(`/ios/job/${id}/cancel`, { method: "POST", body: {}, timeout: 10000 });

async function refresh() {
  let s;
  try { s = await call("/ios/status", { timeout: 8000 }); } catch { s = null; }
  S.helper = s;
  const running = !!s && !versionLess(s.version, MIN);
  $("#ios-badge").hidden = !running;
  $("#helper").hidden = running;
  if (!running) {
    $("#helper-dl").href = DOWNLOAD_URL;
    $("#helper-dl-mac").href = DOWNLOAD_MAC_URL;
    $("#helper-text").textContent = s
      ? `The SOS iOS Helper on this computer is version ${s.version}; this needs ${MIN} or newer. Download and run the new version.`
      : "A web page can't reach an iPhone, so a small program on this computer does it. Install it once; this page finds it by itself.";
      $("#device").hidden = $("#choose").hidden = true;
    return;
  }
  $("#device").hidden = false;
  const d = s.device;
  $("#dev-state").textContent = d ? "connected" : "no iPhone";
  $("#dev-state").className = `tag ${d ? "ok" : "bad"}`;
  $("#dev-text").textContent = d
    ? `${d.name || "iPhone"} · ${d.model || ""} · iOS ${d.ios || "?"}`
    : "Plug the iPhone into this computer with a cable. A locked iPhone is fine.";
  $("#dev-ask").hidden = !(d && s.state && s.state !== "ready");
  if (d && s.state && s.state !== "ready") {
    $("#dev-ask").textContent = {
      locked: "A locked iPhone is fine here — leave it as it is.",
      trust: "A locked iPhone is fine here — you don't need to tap Trust.",
      denied: "A locked iPhone is fine here.",
    }[s.state] || s.message || "";
  }
  S.dev = d || null;
  $("#choose").hidden = !d;
  if (d && (!S.fw || S.fw.udid !== d.udid)) loadFirmware(d);
}

async function loadFirmware(d) {
  $("#dev-fw").textContent = "Checking which firmware Apple is signing…";
  try {
    const fw = await firmware(d.udid);
    S.fw = { ...fw, udid: d.udid };
    $("#dev-fw").textContent = `Will install iOS ${fw.version} (${fw.build}) · ${MB(fw.size)}` +
      (fw.cached ? " · already on this computer" : " · downloads from Apple once");
  } catch (e) {
    S.fw = null;
    $("#dev-fw").textContent = `Couldn't look up the firmware: ${e?.message || e}`;
  }
}

function choose(mode) {
  if (!S.dev) return;
  S.mode = mode;
  const erase = mode === "erase";
  const name = S.dev.name || "this iPhone";
  $("#confirm-title").textContent = erase ? "Erase this iPhone?" : "Reinstall iOS, keeping data?";
  $("#confirm-text").innerHTML = erase
    ? `<b>${name}</b> will be wiped and the latest iOS installed. <b>Everything on it is lost.</b> ` +
      "If Find My was on, it still asks for the customer's Apple ID afterwards."
    : `iOS is reinstalled on <b>${name}</b> and <b>the data is kept</b>. The customer enters their ` +
      "passcode when it restarts. This only works if they know the passcode.";
  $("#confirm-check").textContent = erase
    ? "I've checked with the customer and there's no data to save (or a backup exists)."
    : "The customer knows the passcode, and a backup was taken if the phone could be unlocked.";
  $("#confirm-ok").checked = false;
  $("#confirm-go").disabled = true;
  $("#confirm-go").textContent = erase ? "Erase it" : "Reinstall, keep data";
  $("#confirm").showModal();
}

async function go() {
  $("#confirm").close();
  step("run");
  $("#prog").hidden = false;
  $("#choose").hidden = $("#device").hidden = $("#done").hidden = true;
  $("#prog-title").textContent = S.mode === "erase" ? "Erasing and reinstalling iOS" : "Reinstalling iOS, keeping data";
  try {
    const { job } = await startRestore(S.dev.udid, S.mode);
    S.job = job;
    await watch(job);
  } catch (e) {
    fail(e?.message || String(e));
  }
}

async function watch(id) {
  for (;;) {
    let j;
    try { j = await getJob(id); } catch { await sleep(2500); continue; }
    $("#pbar").style.width = `${Math.max(2, Math.min(100, j.progress || 0))}%`;
    $("#prog-step").textContent = j.stage || "";
    $("#prog-ask").hidden = !j.ask;
    $("#prog-ask").textContent = j.ask || "";
    if (j.state === "running") { await sleep(1500); continue; }
    S.job = null;
    if (j.state === "done") return finish(j.result);
    if (j.state === "cancelled") return fail("Cancelled.");
    return fail(j.message || "It stopped with a problem.");
  }
}

function finish(r) {
  $("#prog").hidden = true;
  $("#done").hidden = false;
  $("#done-title").textContent = r.mode === "erase" ? "Erased and reinstalled" : "Reinstalled — data kept";
  $("#done-text").textContent = `${r.device.name || "iPhone"} now has iOS ${r.firmware.version}. ` +
    "It restarts on its own — leave it plugged in until it does.";
  $("#done-next").hidden = !r.next;
  $("#done-next").textContent = r.next || "";
}

function fail(msg) {
  $("#prog").hidden = true;
  $("#done").hidden = false;
  $("#done-title").textContent = "Stopped";
  $("#done-text").textContent = msg;
  $("#done-next").hidden = true;
}

function again() {
  $("#done").hidden = true;
  S.fw = null;
  refresh();
}

function pickPlatform(which) {
  S.platform = which;
  $("#pick").hidden = true;
  $("#ios-tool").hidden = which !== "iphone";
  $("#android").hidden = which !== "android";
  if (which === "iphone") { refresh(); }
  else {
    const sel = $("#make");
    if (!sel.options.length) { fillMakes(sel); sel.addEventListener("change", () => renderAndroid(document, sel.value)); }
    renderAndroid(document, sel.value);
  }
}

function backToPick() {
  S.platform = null;
  $("#ios-tool").hidden = $("#android").hidden = true;
  $("#pick").hidden = false;
}

function init() {
  if (/iphone|ipad|android/.test(navigator.userAgent.toLowerCase())) return step("mobile");
  $("#pick").hidden = false;
  $("#pick-iphone").addEventListener("click", () => pickPlatform("iphone"));
  $("#pick-android").addEventListener("click", () => pickPlatform("android"));
  $("#ios-back").addEventListener("click", backToPick);
  $("#and-back").addEventListener("click", backToPick);
  for (const b of document.querySelectorAll(".choice-row")) b.addEventListener("click", () => choose(b.dataset.mode));
  $("#confirm-ok").addEventListener("change", (e) => { $("#confirm-go").disabled = !e.target.checked; });
  $("#confirm-go").addEventListener("click", go);
  $("#confirm-cancel").addEventListener("click", () => $("#confirm").close());
  $("#helper-retry").addEventListener("click", refresh);
  $("#cancel").addEventListener("click", () => { if (S.job) cancelJob(S.job).catch(() => {}); });
  $("#again").addEventListener("click", again);
  S.poll = setInterval(() => { if (S.platform === "iphone" && !S.job && $("#prog").hidden) refresh(); }, 3000);
  window.__ready = true;
}

init();
