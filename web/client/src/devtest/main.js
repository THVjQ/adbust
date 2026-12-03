// Device test (/devtest): connect a repaired Android phone over USB, run the
// read-only sweep, let the tech fill the manual checks, save a pass/fail report.

import { Adb, AdbDaemonTransport } from "@yume-chan/adb";
import {
  AdbDaemonWebUsbDevice, AdbDaemonWebUsbDeviceManager,
} from "@yume-chan/adb-daemon-webusb";
import AdbWebCredentialStore from "@yume-chan/adb-credential-web";
import {
  blankReport, reportHtml, reportJson, reportName, setResult, summary, TESTS,
} from "./report.js";
import { SWEEP } from "./sweep.js";
import * as helper from "../threat/ios.js";
import qrcode from "qrcode-generator";

const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) if (k != null) n.append(k);
  return n;
};
const manager = window.__devtest?.manager || AdbDaemonWebUsbDeviceManager.BROWSER;
const credentials = new AdbWebCredentialStore("adbust");
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : "");
const withTimeout = (p, ms, m) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error(m)), ms))]);

const S = { adb: null, info: {}, report: null, sweeping: false };
window.__dt = S;

function step(name) {
  for (const n of document.querySelectorAll("[data-step]")) n.hidden = !n.dataset.step.split(" ").includes(name);
}
function status(t, kind = "info") { const s = $("#status"); s.hidden = !t; s.className = `status ${kind}`; s.textContent = t || ""; }
const sh = (cmd) => S.adb.subprocess.noneProtocol.spawnWaitText(cmd);

async function connect(device) {
  try {
    status("Connecting…");
    const conn = await withTimeout(device.connect(), 10000, "The phone isn't answering. Unplug it and plug it back in.");
    status("Look at the phone and tap Allow (tick \"Always allow\").", "ask");
    const transport = await AdbDaemonTransport.authenticate({ serial: device.serial, connection: conn, credentialStore: credentials });
    S.adb = new Adb(transport);
    S.adb.disconnected.then(onGone, onGone);
    const props = await sh("getprop ro.product.manufacturer; getprop ro.product.model; getprop ro.build.version.release; getprop ro.serialno");
    const [maker, model, release, serial] = props.trim().split(/\r?\n/);
    let imei = "";
    try { imei = (await sh("service call iphonesubinfo 1 s16 com.android.shell 2>/dev/null")).match(/'([0-9. ]+)'/g)?.join("").replace(/[^0-9]/g, "").slice(0, 15) || ""; } catch { /* ok */ }
    S.info = { maker: cap(maker), model, os: release, serial: (serial || device.serial || "").trim(), imei, name: `${cap(maker)} ${model}`.trim() };
    $("#dev").textContent = `${S.info.name} · Android ${release}`;
    status("");
    step("run");
    S.report = blankReport({ device: S.info, platform: "android" });
    render();
    await sweep();
  } catch (e) {
    status(e?.message || String(e), "error");
    step("connect");
  }
}

function onGone() {
  if (!S.adb) return;
  S.adb = null;
  $("#dev").textContent = "";
  status("Phone unplugged. Plug it back in and connect again.", "error");
}

/** Run each read-only command once, feed its text to the parsers. */
async function sweep() {
  if (!S.adb || S.sweeping) return;
  S.sweeping = true;
  $("#resweep").disabled = true;
  const cache = new Map();
  for (const s of SWEEP) {
    try {
      if (!cache.has(s.cmd)) cache.set(s.cmd, await sh(s.cmd + " 2>/dev/null"));
      const r = s.parse(cache.get(s.cmd));
      setResult(S.report, s.into || s.key, r);
    } catch (e) {
      setResult(S.report, s.into || s.key, { result: "skip", how: "auto", note: "Couldn't read: " + (e?.message || e) });
    }
    render();
  }
  S.sweeping = false;
  $("#resweep").disabled = false;
  render();
}

const PILL = { pass: "Pass", fail: "Fail", skip: "skip" };

function render() {
  if (!S.report) return;
  const box = $("#tests");
  box.replaceChildren();
  let group = "";
  for (const t of S.report.tests) {
    if (t.group !== group) { group = t.group; box.append(el("h3", { className: "dt-group" }, group)); }
    const row = el("div", { className: `dt-row ${t.result}` });
    const pills = el("div", { className: "dt-pills" });
    for (const v of ["pass", "fail", "skip"]) {
      const b = el("button", { className: `pill pill-${v}${t.result === v ? " on" : ""}` }, PILL[v]);
      b.addEventListener("click", () => { setResult(S.report, t.key, { result: v, how: t.how === "auto" ? "prompt" : t.how }); render(); });
      pills.append(b);
    }
    const note = el("input", { className: "dt-note", type: "text", value: t.note, placeholder: "note" });
    note.addEventListener("change", () => setResult(S.report, t.key, { note: note.value }));
    row.append(
      el("div", { className: "dt-main" }, el("b", {}, t.name), el("span", { className: "dt-how" }, t.how)),
      pills, note);
    box.append(row);
  }
  const s = summary(S.report);
  const v = $("#verdict");
  v.className = `verdict ${s.fail ? "FAIL" : s.tested ? "CLEAN" : "INFO"}`;
  v.textContent = `${s.pass} passed · ${s.fail} failed · ${s.skip} not tested`;
}

function save() {
  S.report.tech = $("#tech").value.trim();
  S.report.ticket = $("#ticket").value.trim();
  S.report.at = new Date().toISOString();
}
function download() {
  save();
  const a = el("a", { href: URL.createObjectURL(new Blob([reportJson(S.report)], { type: "application/json" })), download: reportName(S.report, "json") });
  document.body.append(a); a.click(); a.remove();
}
function print() {
  save();
  const w = window.open("", "_blank");
  if (!w) return;
  w.document.write(reportHtml(S.report)); w.document.close(); w.focus(); w.print();
}

function pickAndroid() {
  if (!manager || !window.isSecureContext) return step("browser");
  step("connect");
}

function pickIphone() {
  S.info = { name: "iPhone / iPad", platform: "ios" };
  $("#dev").textContent = "iPhone / iPad";
  S.report = blankReport({ device: { name: "iPhone / iPad" }, platform: "ios" });
  step("run");
  $("#qr-card").hidden = false;
  $("#resweep").hidden = false;   // on iPhone it re-reads via the helper
  try {
    const url = location.origin + "/screentest";
    const qr = qrcode(0, "M"); qr.addData(url); qr.make();
    $("#qr-img").innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
    $("#qr-img").dataset.url = url;
  } catch { /* qr is a convenience */ }
  render();
  iosAuto();   // best-effort: fill battery/serial from the helper if it's here
}

/** Pull battery health, cycle count, identity and panic logs off the iPhone
 *  via the SOS iOS Helper (1.4.0+). Everything is best-effort: if the helper
 *  isn't there, or the phone isn't trusted, the QR + manual flow still works. */
async function iosAuto() {
  $("#resweep").disabled = true;
  status("Reading the iPhone over USB…");
  try {
    if (!(await helper.present())) {
      status("No helper on this PC — screen & touch work via the QR, tick the rest by hand. "
        + "Install the SOS iOS Helper for auto battery, cycles and serial.", "ask");
      return;
    }
    let d;
    try {
      d = await helper.deviceTest();
    } catch (e) {
      if (e.code === "none") return status("Plug the iPhone into this PC over USB, then press Re-read the phone.", "ask");
      if (e.code === "trust" || e.status === 409) return status("Unlock the iPhone and tap “Trust”, then press Re-read the phone.", "ask");
      if (e.status === 404) return status("The installed helper is too old for auto readings — update it. Screen & touch still work via the QR.", "ask");
      throw e;
    }
    S.info = { name: d.name || "iPhone / iPad", model: d.model, serial: d.serial,
               imei: d.imei, os: d.ios, platform: "ios" };
    Object.assign(S.report.device, { name: S.info.name, model: d.model || "",
      serial: d.serial || "", imei: d.imei || "", os: d.ios || "" });
    $("#dev").textContent = `${d.name || d.model || "iPhone"}${d.ios ? ` · iOS ${d.ios}` : ""}`;

    const b = d.battery || {};
    if (b.max_capacity_pct != null) {
      const ok = b.max_capacity_pct >= 80;
      setResult(S.report, "battery", { result: ok ? "pass" : "fail", how: "auto",
        note: `Health ${b.max_capacity_pct}%${b.cycle_count != null ? `, ${b.cycle_count} cycles` : ""}.` });
    } else if (b.cycle_count != null) {
      setResult(S.report, "battery", { result: "skip", how: "auto", note: `${b.cycle_count} charge cycles (health unreadable).` });
    }
    if (typeof d.panics === "number") {
      setResult(S.report, "parts", {
        result: d.panics ? "skip" : "pass", how: d.panics ? "prompt" : "auto",
        note: d.panics ? `${d.panics} panic log(s) on the phone — check for a board/part fault.` : "No panic logs." });
    }
    render();
    status("Battery, serial and panic logs read automatically. Do the screen & touch test on the phone, then tick the rest.", "ok");
  } catch (e) {
    status("Couldn't read the iPhone automatically — use the QR screen test and tick by hand. " + (e?.message || ""), "ask");
  } finally {
    $("#resweep").disabled = false;
  }
}

function init() {
  if (/iphone|ipad|android/.test(navigator.userAgent.toLowerCase())) return step("mobile");
  step("pick");
  $("#pick-android").addEventListener("click", pickAndroid);
  $("#pick-iphone").addEventListener("click", pickIphone);
  $("#connect-back")?.addEventListener("click", () => { S.adb = null; step("pick"); });
  $("#connect").addEventListener("click", async () => {
    try { const d = await manager.requestDevice(); if (d) connect(d); }
    catch (e) { status(e?.message || String(e), "error"); }
  });
  $("#resweep").addEventListener("click", () => (S.report?.platform === "ios" ? iosAuto() : sweep()));
  $("#download").addEventListener("click", download);
  $("#print").addEventListener("click", print);
  navigator.usb?.addEventListener("connect", async () => {
    if (S.adb) return;
    for (const d of await manager.getDevices()) { connect(d); break; }
  });
  window.__ready = true;
}

init();
