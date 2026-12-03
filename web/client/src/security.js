// adbust Security check (/security): stalkerware and spyware check for an
// Android phone (WebUSB, this page's own adb connection) or an iPhone (through
// the SOS iOS Helper). The checking and cleaning live in threat/ui.js.

import { Adb, AdbDaemonTransport } from "@yume-chan/adb";
import {
  AdbDaemonWebUsbDevice,
  AdbDaemonWebUsbDeviceManager,
} from "@yume-chan/adb-daemon-webusb";
import AdbWebCredentialStore from "@yume-chan/adb-credential-web";
import { ReadableStream } from "@yume-chan/stream-extra";
import {
  initThreat, onPhoneConnected, onPhoneDisconnected, openIos, openThreat,
} from "./threat/ui.js";

const HELPER = "/data/local/tmp/adbust-applist.dex";
const $ = (s) => document.querySelector(s);

const state = {
  adb: null, device: null, phone: "", busy: false,
  view: "pick",                // "pick", "connect", "threat", "ios"
  wantAndroid: false,          // the tech chose Android: connect when it appears
  phoneInfo: { maker: "", model: "", release: "", serial: "" },
};

const manager = AdbDaemonWebUsbDeviceManager.BROWSER;
const credentials = new AdbWebCredentialStore("adbust");
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : "");
const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, rej) =>
  setTimeout(() => rej(new Error(msg)), ms))]);

function platform() {
  const ua = navigator.userAgent.toLowerCase();
  return /iphone|ipad|ipod|android/.test(ua) ? "mobile" : "desktop";
}

function clientId() {
  try {
    let id = localStorage.getItem("adbust-client");
    if (!id) { id = crypto.randomUUID(); localStorage.setItem("adbust-client", id); }
    return id;
  } catch { return crypto.randomUUID(); }
}

function track(event) {
  fetch("api/usage", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client: clientId(), event, phone: state.phone }),
  }).catch(() => {});
}

async function phoneId(serial) {
  try {
    const buf = await crypto.subtle.digest("SHA-256",
      new TextEncoder().encode("adbust-phone:" + serial));
    return [...new Uint8Array(buf).slice(0, 8)]
      .map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch { return ""; }
}

function status(text, kind = "info") {
  const s = $("#status");
  s.className = `status ${kind}`;
  s.textContent = text;
  s.hidden = !text;
}

function realStep(name) {
  for (const n of document.querySelectorAll("[data-step]"))
    n.hidden = !n.dataset.step.split(" ").includes(name);
}

// threat/ui.js goes "back" to "main" or "connect": here that's the phone choice.
function showStep(name) {
  if (name === "main" || name === "connect") {
    state.view = "pick";
    state.wantAndroid = false;
    realStep("pick");
    return;
  }
  realStep(name);
}

const sh = (cmd) => state.adb.subprocess.noneProtocol.spawnWaitText(cmd);

async function pushHelper() {
  const res = await fetch("adbust-applist.dex", { cache: "no-cache" });
  if (!res.ok) throw new Error("could not download the app-list helper");
  const bytes = new Uint8Array(await res.arrayBuffer());
  const sync = await state.adb.sync();
  try {
    await sync.write({
      filename: HELPER,
      file: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
      permission: 0o644,
    });
  } finally {
    await sync.dispose();
  }
}

async function connect(device) {
  if (state.busy || state.adb) return false;
  state.busy = true;
  try {
    status("Connecting to the phone…");
    let conn;
    try {
      conn = await withTimeout(device.connect(), 10000,
        "The phone isn't answering over USB. Unplug it and plug it back in.");
    } catch (e) {
      if (e instanceof AdbDaemonWebUsbDevice.DeviceBusyError ||
          /claim|busy|access/i.test(String(e?.message))) {
        throw new Error("Another program is using the phone's USB connection " +
          "(adb, Android Studio, Smart Switch, or adbust open in another tab). " +
          "Close it, unplug the phone and plug it back in.");
      }
      throw e;
    }
    status("Look at the phone and tap Allow (tick \"Always allow\").", "ask");
    const transport = await AdbDaemonTransport.authenticate({
      serial: device.serial, connection: conn, credentialStore: credentials,
    });
    state.adb = new Adb(transport);
    state.device = device;
    state.phone = await phoneId(device.serial);
    state.adb.disconnected.then(onDisconnected, onDisconnected);
    const props = await sh("getprop ro.product.manufacturer; getprop " +
      "ro.product.model; getprop ro.build.version.release");
    const [maker, model, release] = props.trim().split(/\r?\n/);
    state.phoneInfo = { maker: cap(maker), model, release, serial: device.serial };
    $("#phone").textContent = `${cap(maker)} ${model} · Android ${release}`;
    status("");
    track("connect");
    onPhoneConnected();
    openThreat();
    return true;
  } catch (e) {
    console.error(e);
    status(e?.message || String(e), "error");
    try { await state.adb?.close(); } catch { /* gone */ }
    state.adb = null;
    return false;
  } finally {
    state.busy = false;
  }
}

function onDisconnected() {
  if (!state.adb) return;
  state.adb = null;
  $("#phone").textContent = "";
  onPhoneDisconnected();
}

async function autoConnect() {
  if (!manager || state.adb || !state.wantAndroid) return;
  for (const d of await manager.getDevices()) {
    if (await connect(d)) return;
  }
}

function pickAndroid() {
  const brave = !!navigator.brave;
  if (brave) $("#brave-note").hidden = false;
  if (brave || !manager || !window.isSecureContext) {
    state.view = "browser";
    realStep("browser");
    return;
  }
  state.wantAndroid = true;
  if (state.adb) { openThreat(); return; }
  state.view = "connect";
  realStep("connect");
  status("");
  autoConnect();
}

function init() {
  track("visit");
  if (platform() === "mobile") return realStep("mobile");
  realStep("pick");
  initThreat({
    sh, pushHelper, HELPER, state, showStep, renderBar: () => {}, track, clientId,
    phoneInfo: () => state.phoneInfo,
  });
  $("#pick-android").addEventListener("click", pickAndroid);
  $("#pick-iphone").addEventListener("click", openIos);
  $("#connect-back").addEventListener("click", () => showStep("main"));
  $("#connect").addEventListener("click", async () => {
    try {
      const d = await manager.requestDevice();
      if (d) connect(d);
    } catch (e) {
      status(e?.message || String(e), "error");
    }
  });
  navigator.usb?.addEventListener("connect", () => setTimeout(autoConnect, 500));
  // ?android / ?iphone open that check straight away (links from other pages).
  const q = new URLSearchParams(location.search);
  if (q.has("android")) pickAndroid();
  else if (q.has("iphone")) openIos();
}

init();
