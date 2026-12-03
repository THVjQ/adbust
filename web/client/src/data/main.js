// adbust data transfer (/data): copy photos, contacts, messages and more
// between Android phones, iPhones and a USB drive. Linked from the home page.

import { AdbDaemonWebUsbDeviceManager } from "@yume-chan/adb-daemon-webusb";
import qrcode from "qrcode-generator";
import { AndroidPhone } from "./android.js";
import * as iphone from "./iphone.js";
import { canPickFolder, FolderTarget } from "./usb.js";
import { capability, CATS, checklist, cloneOffered, defaults, TITLES } from "./plan.js";
import { AndroidSink, AndroidSource, FolderSink, IPhoneSource, LinkSink, plural } from "./run.js";
import { createRoom, Link } from "./link.js";
import { startReceive } from "./receive.js";
import { esc, humanSize } from "./formats.js";
import { chosen, describe, entries, recommended, sizeOf } from "./inventory.js";
import { openPicker, resetThumbs, strip } from "./picker.js";
import { SpeedMeter } from "./speed.js";

const $ = (s, r = document) => r.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) if (k != null) n.append(k);
  return n;
};

// Test harness hooks (set before this module runs): fake devices.
const T = window.__dataTest || {};
const manager = T.manager || AdbDaemonWebUsbDeviceManager.BROWSER;
const connectAndroid = (d, ask) => (T.connectAndroid ? T.connectAndroid(d, ask, AndroidPhone)
                                                    : AndroidPhone.connect(d, ask));
const ios = iphone;
const pickFolder = () => (T.pickFolder ? T.pickFolder(FolderTarget) : FolderTarget.pick());

const S = {
  src: null, dst: null,        // {kind, phone|dev|target, name}
  inv: null, sel: {}, err: {},  // what's on the old phone, and what's ticked
  touched: new Set(), defaultsFor: null, extra: {}, scanning: false, srcObj: null,
  running: false, abort: null,
  results: [], started: 0, ended: 0,
  link: null, sink: null, source: null, manifestReady: false,
};
window.__data = S;

function status(text, kind = "info") {
  const s = $("#status");
  s.className = `status ${kind}`;
  s.textContent = text || "";
}

function clientId() {
  try {
    let id = localStorage.getItem("adbust-client");
    if (!id) { id = crypto.randomUUID(); localStorage.setItem("adbust-client", id); }
    return id;
  } catch { return crypto.randomUUID(); }
}
function track(event) {
  fetch("api/usage", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client: clientId(), event }) }).catch(() => {});
}

// ------------------------------------------------------------ choosing devices

function side(which) { return which === "from" ? "src" : "dst"; }

function showDev(which, html, extra) {
  const box = $(`#${which} .dev`);
  box.hidden = !html;
  box.innerHTML = html || "";
  if (extra) box.append(extra);
}

function markChoice(which, kind) {
  for (const b of document.querySelectorAll(`#${which} .choice`))
    b.classList.toggle("on", b.dataset.kind === kind);
}

async function choose(which, kind) {
  if (S.running) return;
  const key = side(which);
  const other = S[key === "src" ? "dst" : "src"];
  await release(key);
  markChoice(which, kind);
  status("");
  $("#helper").hidden = true;
  try {
    if (kind === "android") {
      showDev(which, "<b>Pick the phone in the box that opens…</b>");
      const device = await manager.requestDevice();
      if (!device) { showDev(which, ""); markChoice(which, ""); return; }
      if (other?.kind === "android" && other.phone.serial === device.serial)
        throw new Error("That's the same phone as on the other side. Plug in the other phone and pick it.");
      showDev(which, "<b>Connecting…</b><p class=\"hint\">Look at the phone and tap Allow (tick \"Always allow\").</p>");
      const phone = await connectAndroid(device, (t) => status(t, "ask"));
      S[key] = { kind, phone, name: phone.name };
      status("");
      showDev(which, `<b>${esc(phone.name)}</b><p class="hint">Android ${esc(phone.info.release)}</p>`);
      phone.adb?.disconnected?.then?.(() => onGone(key));
    } else if (kind === "iphone") {
      await chooseIphone(which, key, other);
      // Old iPhone picked after "to iPhone": now the whole-iPhone copy may be possible.
      if (key === "src" && S.src && S.dst === QR_ONLY) await chooseIphone("to", "dst", S.src);
    } else if (kind === "folder") {
      if (!canPickFolder() && !T.pickFolder) throw new Error("This browser can't save to a folder. Use Chrome or Edge.");
      const target = await pickFolder();
      S[key] = { kind, target, name: target.name };
      showDev(which, `<b>${esc(target.name)}</b><p class="hint">A new folder is made inside it for this copy.</p>`);
    }
  } catch (e) {
    if (e?.name === "NotFoundError" || e?.name === "AbortError") {      // chooser closed
      showDev(which, "");
      markChoice(which, "");
    } else {
      showDev(which, `<b>Not connected</b><p class="hint">${esc(e?.message || e)}</p>`);
      markChoice(which, "");
    }
    S[key] = null;
  }
  await refreshWhat();
}

let iosPoll = null;
const QR_ONLY = { kind: "iphone", dev: null, name: "the new iPhone" };
const qrText = "<b>Over Wi-Fi, no cable needed</b><p class=\"hint\">After you press Start, the iPhone scans a QR code with its Camera and saves things into Photos, Contacts and Calendar.</p>";

async function chooseIphone(which, key, other) {
  clearTimeout(iosPoll);
  showDev(which, "<b>Looking for the iOS helper…</b>");
  const h = await ios.helperDevices();
  $("#helper-dl").href = iphone.DOWNLOAD_URL;
  // Sending TO an iPhone works without the helper (QR code + Wi-Fi). The
  // helper and a cable are only needed for the whole-iPhone copy.
  if (key === "dst" && (other?.kind !== "iphone" || !other.dev || !h || h.outdated ||
                        !h.devices.some((d) => d.udid !== other.dev.udid))) {
    if (h && !h.outdated) { $("#helper-badge").hidden = false; S.helperVersion = h.version; }
    S.dst = QR_ONLY;
    showDev(which, qrText);
    return;
  }
  if (!h || h.outdated) {
    $("#helper").hidden = false;
    $("#helper-text").textContent = h?.outdated
      ? `The SOS iOS Helper on this computer is version ${h.version}; data transfer needs ${iphone.MIN_DATA_HELPER} or newer. Download and run the new version (it replaces the old one).`
      : "A web page can't reach an iPhone, so a small program on this computer does it. Install it once; this page finds it by itself.";
    showDev(which, "<b>Waiting for the iOS helper…</b>");
    $("#helper-badge").hidden = true;
    S._retry = () => choose(which, "iphone");
    return;
  }
  $("#helper-badge").hidden = false;
  S.helperVersion = h.version;
  const taken = other?.kind === "iphone" ? other.dev.udid : "";
  const list = h.devices.filter((d) => d.udid !== taken);
  if (!list.length) {
    showDev(which, `<b>Plug in the iPhone and unlock it</b><p class="hint">${h.devices.length ? "The other iPhone is already in use on the other side." : "No iPhone found on USB yet."}</p>`);
    iosPoll = setTimeout(() => { if (!S[key]) chooseIphone(which, key, other); }, 3000);
    return;
  }
  let dev = list[0];
  const render = () => {
    const sel = list.length > 1 ? el("select", {},
      ...list.map((d) => el("option", { value: d.udid, selected: d.udid === dev.udid },
        `${d.name || "iPhone"} · ${iphone.modelName(d.model)} · iOS ${d.ios}`))) : null;
    sel?.addEventListener("change", () => {
      dev = list.find((d) => d.udid === sel.value);
      render();
    });
    const ready = dev.state === "ready";
    const trust = ready ? null : el("button", { className: "small primary" }, "Ask the iPhone to trust this computer");
    trust?.addEventListener("click", async () => {
      trust.disabled = true;
      trust.textContent = "Unlock the iPhone and tap Trust…";
      for (let i = 0; i < 30 && !S[key]; i++) {
        const r = await ios.pair(dev.udid).catch((e) => ({ state: "error", message: e.message }));
        if (r.state === "ready") { dev.state = "ready"; break; }
        await new Promise((res) => setTimeout(res, 2000));
      }
      if (dev.state === "ready") { S[key] = { kind: "iphone", dev, name: dev.name || "iPhone" }; render(); await refreshWhat(); }
      else { trust.disabled = false; trust.textContent = "Try again"; }
    });
    const box = el("div");
    if (sel) box.append(sel);
    if (trust) box.append(el("p", { className: "hint" }, dev.message || "The iPhone needs to trust this computer."), trust);
    showDev(which, `<b>${esc(dev.name || "iPhone")}</b><p class="hint">${esc(iphone.modelName(dev.model))} · iOS ${esc(dev.ios)}</p>`, box);
    S[key] = ready ? { kind: "iphone", dev, name: dev.name || "iPhone" } : key === "dst" ? QR_ONLY : null;
  };
  render();
}

async function release(key) {
  const cur = S[key];
  S[key] = null;
  if (key === "src") {
    if (S.srcObj?.job && !S.running) {
      iphone.cancelJob(S.srcObj.job).catch(() => {});
      S.srcObj.finish().catch(() => {});
    }
    resetInventory();
    $("#scan").hidden = true;
  }
  if (cur?.kind === "android") await cur.phone.close().catch(() => {});
}

function onGone(key) {
  const cur = S[key];
  if (!cur) return;
  const which = key === "src" ? "from" : "to";
  if (S.running) status(`The ${key === "src" ? "old" : "new"} phone was unplugged. Plug it back in, pick it again and press Start: things already copied are skipped.`, "error");
  S[key] = null;
  if (key === "src" && !S.running) { resetInventory(); $("#scan").hidden = true; }
  markChoice(which, "");
  showDev(which, "<b>Unplugged</b>");
  refreshWhat();
}

// ------------------------------------------------------------ what's on the old phone

// S.inv[cat] = entries (see inventory.js), S.sel[cat] = Set of chosen keys,
// S.err[cat] = why a category couldn't be read. Android phones are read as
// soon as they're picked; iPhones when the tech presses "Read the iPhone"
// (it needs a backup, which takes a while).

const FAIL = (e) => (e?.code === "denied" ? "This phone doesn't let a computer read these."
  : e?.message && !/^Couldn't read/.test(e.message) ? `Couldn't read these: ${e.message}` : "Couldn't read these.");
const FOUND = {
  photos: (n) => plural(n, "photo or video", "photos and videos"), music: (n) => plural(n, "song or recording", "songs and recordings"),
  files: (n) => plural(n, "file"), contacts: (n) => plural(n, "contact"), messages: (n) => plural(n, "chat"),
  calls: (n) => plural(n, "call"), calendar: (n) => plural(n, "event"), apps: (n) => plural(n, "app"),
  whatsapp: (n) => plural(n, "WhatsApp folder"),
};

function resetInventory() {
  S.inv = null; S.sel = {}; S.err = {}; S.touched = new Set(); S.defaultsFor = null;
  S.extra = {}; S.scanning = false; S.srcObj = null; S.readCats = null;
  resetThumbs();
}

function scanUi(title) {
  $("#scan").hidden = false;
  $("#scan-title").textContent = title;
  $("#scan-list").replaceChildren();
  $("#scan-ask").hidden = true;
  $("#scan-bar").style.width = "0%";
  const rows = new Map();
  return {
    row(cat, text, kind = "run") {
      let li = rows.get(cat);
      if (!li) { li = el("li"); rows.set(cat, li); $("#scan-list").append(li); }
      li.className = kind;
      li.replaceChildren(el("b", {}, `${TITLES[cat]}: `), text);
    },
    bar(f) { $("#scan-bar").style.width = `${Math.round(Math.min(1, f) * 100)}%`; },
  };
}

async function readCat(cat, ui, fn, i, n, token) {
  ui.row(cat, "looking…");
  try {
    const ents = await fn();
    if (S.src !== token) return false;
    S.inv[cat] = ents;
    ui.row(cat, ents.length ? `${FOUND[cat](ents.length)} found` +
      (["photos", "music", "files", "whatsapp"].includes(cat) && ents.length ? ` (${humanSize(ents.reduce((k, e) => k + e.size, 0))})` : "")
      : "none on the phone", "ok");
  } catch (e) {
    if (S.src !== token) return false;
    S.inv[cat] = [];
    S.err[cat] = FAIL(e);
    ui.row(cat, S.err[cat], "warn");
  }
  ui.bar((i + 1) / n);
  return true;
}

async function scanAndroid() {
  const token = S.src;
  S.scanning = true;
  S.inv = {};
  const source = new AndroidSource(S.src.phone);
  S.srcObj = source;
  const ui = scanUi(`Looking at what's on ${S.src.name}…`);
  $("#cats").hidden = true;
  $("#start").hidden = true;
  const jobs = [
    ["photos", async () => entries("photos", await source.files("photos"))],
    ["whatsapp", async () => entries("whatsapp", await source.whatsapp())],
    ["contacts", async () => entries("contacts", await source.contacts())],
    ["messages", async () => entries("messages", await source.messages())],
    ["calls", async () => entries("calls", await source.calls())],
    ["calendar", async () => {
      const cal = await source.calendar();
      S.extra.calSynced = cal.synced;
      return entries("calendar", cal.events);
    }],
    ["music", async () => entries("music", await source.files("music"))],
    ["files", async () => entries("files", await source.files("files"))],
    ["apps", async () => entries("apps", await source.apps())],
  ];
  for (const [i, [cat, fn]] of jobs.entries()) {
    if (!(await readCat(cat, ui, fn, i, jobs.length, token))) return;
  }
  S.scanning = false;
  $("#scan").hidden = true;
  await refreshWhat();
}

/** iPhone: the helper copies the chosen kinds off first, then they're shown. */
async function readIphone() {
  const cats = [...document.querySelectorAll("#cats input[data-cat]:checked")].map((i) => i.dataset.cat);
  if (!cats.length) { status("Tick at least one thing to read off the iPhone.", "error"); return; }
  const token = S.src;
  const source = new IPhoneSource(S.src.dev);
  S.srcObj = source;
  S.scanning = true;
  S.inv = null;
  S.abort = new AbortController();
  const ui = scanUi(`Reading ${S.src.name}…`);
  $("#cats").hidden = true;
  $("#start").hidden = true;
  $("#scan-cancel").hidden = false;
  try {
    await source.prepare(cats, {
      signal: S.abort.signal,
      helperJob(j) {
        $("#scan-title").textContent = j.stage || `Reading ${S.src?.name || "the iPhone"}…`;
        $("#scan-ask").hidden = !j.ask;
        $("#scan-ask").textContent = j.ask || "";
        ui.bar((j.progress || 0) / 100 * 0.9);
      },
      askPassword,
    });
  } catch (e) {
    S.scanning = false;
    $("#scan-cancel").hidden = true;
    if (S.src !== token) return;
    $("#scan").hidden = true;
    S.srcObj = null;
    status(S.abort.signal.aborted ? "Stopped reading the iPhone." : (e?.message || String(e)), "error");
    await source.finish().catch(() => {});
    await refreshWhat();
    return;
  }
  $("#scan-cancel").hidden = true;
  $("#scan-ask").hidden = true;
  $("#scan-title").textContent = `What's on ${S.src.name}`;
  S.inv = {};
  S.readCats = new Set(cats);
  const jobs = cats.map((c) => [c, {
    photos: async () => entries("photos", await source.files("photos")),
    contacts: async () => entries("contacts", await source.contacts()),
    messages: async () => entries("messages", await source.messages()),
    calls: async () => entries("calls", await source.calls()),
    calendar: async () => {
      const cal = await source.calendar();
      S.extra.calSynced = cal.synced;
      return entries("calendar", cal.events);
    },
    apps: async () => entries("apps", await source.apps()),
  }[c]]).filter(([, fn]) => fn);
  for (const [i, [cat, fn]] of jobs.entries()) {
    if (!(await readCat(cat, ui, fn, i, jobs.length, token))) return;
  }
  S.scanning = false;
  $("#scan").hidden = true;
  await refreshWhat();
}

/** Ticks as they should be for this destination, unless the tech changed them. */
function applyDefaults() {
  const src = S.src.kind, dst = S.dst?.kind || "folder";
  if (S.defaultsFor === dst) return;
  S.defaultsFor = dst;
  const def = new Set(defaults(src, dst));
  for (const c of CATS) {
    const ents = S.inv?.[c];
    if (!ents || S.touched.has(c)) continue;
    S.sel[c] = def.has(c) ? recommended(c, ents, src, dst) : new Set();
  }
}

function thumbsFor(cat) {
  if (cat !== "photos" || !S.srcObj?.thumbs) return null;
  if (S.src?.kind === "iphone" && iphone.versionLess(S.helperVersion || "0", iphone.THUMBS_HELPER)) return null;
  return (ents) => S.srcObj.thumbs(ents);
}

function usable(c) {
  const cap = S.dst ? capability(S.src.kind, S.dst.kind, c) : { can: "yes", note: "" };
  return { cap, ok: cap.can !== "no" && !!S.inv?.[c]?.length && !S.err[c] };
}

/** What will be copied: [{cat, n, size}] */
function plan() {
  return CATS.map((c) => ({ cat: c, ...usable(c) }))
    .filter((x) => x.ok && S.sel[x.cat]?.size)
    .map((x) => ({ cat: x.cat, n: S.sel[x.cat].size, size: sizeOf(S.inv[x.cat], S.sel[x.cat]) }));
}

function updateStart() {
  const p = plan();
  const btn = $("#start");
  const n = p.reduce((k, x) => k + x.n, 0), size = p.reduce((k, x) => k + x.size, 0);
  if (!S.dst) {
    btn.disabled = true;
    btn.textContent = "Start copying";
    $("#what-hint").textContent = "Now choose where to copy to (step 2).";
    return;
  }
  btn.disabled = !n;
  btn.textContent = n ? `Start copying${size ? ` (${humanSize(size)})` : ""}` : "Choose something to copy";
  $("#what-hint").textContent = n ? `Will copy: ${p.map((x) => describe(x.cat, S.inv[x.cat], S.sel[x.cat])
    .replace(/ files?$/, (m) => (x.cat === "music" ? ` audio${m}` : x.cat === "files" ? ` other${m}` : m))).join(", ")}.` : "";
}

async function refreshWhat() {
  if (!S.src) { $("#what").hidden = true; return; }
  $("#what").hidden = false;
  const src = S.src.kind, dst = S.dst?.kind;
  const canClone = cloneOffered(src, dst) && !!S.src.dev && !!S.dst?.dev;
  $("#clone").hidden = !canClone;
  const cloneMode = canClone && $("input[name=mode]:checked")?.value === "clone";
  $("#scan-cancel").hidden = true;
  if (S.scanning) return;
  if (cloneMode) {
    $("#scan").hidden = true;
    $("#cats").hidden = true;
    $("#rescan").hidden = true;
    $("#start").hidden = false;
    $("#start").disabled = false;
    $("#start").textContent = "Copy the whole iPhone";
    $("#what-hint").textContent = "";
    return;
  }
  if (src === "android" && !S.inv) { scanAndroid(); return; }
  $("#start").hidden = false;
  $("#cats").hidden = false;
  if (src === "iphone" && !S.inv) return drawIphoneAsk();
  applyDefaults();
  drawCats();
}

/** iPhone, before reading it: which kinds to read off (reading takes a while). */
function drawIphoneAsk() {
  const dst = S.dst?.kind || "folder";
  const def = new Set(defaults("iphone", dst));
  const box = $("#cats");
  const prev = new Map([...box.querySelectorAll("input[data-cat]")].map((i) => [i.dataset.cat, i.checked]));
  box.replaceChildren(el("p", { className: "hint" },
    "First the iPhone is read, then you can see everything and pick exactly what to copy. " +
    "Contacts, messages, calls and calendar come from a backup the helper makes (and deletes afterwards): " +
    "it can take 10–40 minutes, and the iPhone may ask for its passcode."));
  $("#rescan").hidden = true;
  for (const c of CATS) {
    const cap = capability("iphone", S.dst ? dst : "folder", c);
    if (capability("iphone", "folder", c).can === "no") continue;      // music, files
    const input = el("input", { type: "checkbox", disabled: cap.can === "no" });
    input.dataset.cat = c;
    input.checked = !input.disabled && (prev.has(c) ? prev.get(c) : def.has(c));
    const word = { yes: "", partial: "Partly: ", no: "Can't: " }[cap.can];
    box.append(el("label", { className: `row${cap.can === "no" ? " no" : ""}` }, input,
      el("span", { className: "title" }, TITLES[c]),
      el("span", { className: "what" }, word ? el("b", { className: `cap${cap.can}` }, word) : null, S.dst ? cap.note : "")));
  }
  $("#start").disabled = false;
  $("#start").textContent = "Read the iPhone";
  $("#what-hint").textContent = S.dst ? "" : "You can choose where to copy to (step 2) while it reads.";
}

function drawCats() {
  const src = S.src.kind;
  const box = $("#cats");
  box.replaceChildren();
  if (bothSamsung()) box.append(smartSwitchCard());
  $("#rescan").hidden = false;
  for (const c of CATS) {
    const ents = S.inv[c];
    if (!ents) {
      if (src === "iphone" && capability("iphone", "folder", c).can !== "no") {
        box.append(el("div", { className: "cat no" }, el("div", { className: "cat-top" },
          el("span", { className: "title" }, TITLES[c]),
          el("span", { className: "muted" }, "not read: press \"Read again\" and tick it to include"))));
      }
      continue;
    }
    const { cap, ok } = usable(c);
    const sel = S.sel[c] || (S.sel[c] = new Set());
    const input = el("input", { type: "checkbox", disabled: !ok });
    input.dataset.cat = c;
    const on = ok ? ents.filter((e) => sel.has(e.key)).length : 0;
    input.checked = on > 0 && on === ents.length;
    input.indeterminate = on > 0 && on < ents.length;
    input.addEventListener("change", () => {
      S.touched.add(c);
      if (sel.size) sel.clear();
      else {
        const rec = recommended(c, ents, src, S.dst?.kind);
        for (const k of rec.size ? rec : ents.map((e) => e.key)) sel.add(k);
      }
      drawCats();
    });
    const size = ents.reduce((k, e) => k + (e.size || 0), 0);
    const count = S.err[c] ? S.err[c]
      : !ents.length ? "none on the phone"
      : `${on.toLocaleString()} of ${FOUND[c](ents.length)} chosen` +
        (size ? on ? ` · ${humanSize(sizeOf(ents, sel))} of ${humanSize(size)}` : ` · ${humanSize(size)}` : "");
    const choose = el("button", { className: "small" }, c === "photos" ? "See and choose…" : "Choose…");
    choose.disabled = !ok;
    choose.addEventListener("click", () => openPicker({
      cat: c, title: TITLES[c], ents, sel, grid: c === "photos", thumbs: thumbsFor(c),
      note: pickNote(c),
      onClose: () => { S.touched.add(c); drawCats(); },
    }));
    const word = cap.can === "partial" ? "Partly: " : cap.can === "no" ? "Can't: " : "";
    const card = el("div", { className: `cat${ok ? "" : " no"}` },
      el("div", { className: "cat-top" },
        el("label", { className: "cat-tick" }, input, el("span", { className: "title" }, TITLES[c])),
        el("span", { className: "cat-count" }, count),
        choose),
      cap.note ? el("p", { className: "what" }, word ? el("b", { className: `cap${cap.can}` }, word) : null, cap.note) : null);
    if (c === "whatsapp" && ok) {
      const note = waBackupNote(ents);
      if (note) card.append(el("p", { className: "what wa-note" }, el("b", { className: "cappartial" }, "Chats: "), note));
    }
    if (c === "photos" && ok) {
      const s = strip(c, ents, thumbsFor(c));
      s.addEventListener("click", () => choose.click());
      card.append(s);
    }
    box.append(card);
  }
  updateStart();
}

/** Is WhatsApp's chat backup missing or old? Then say how to make a fresh one. */
function waBackupNote(ents) {
  const how = "on the old phone open WhatsApp → Settings → Chats → Chat backup → Back up, wait until it finishes, then press \"Read again\" above.";
  for (const pkg of new Set(ents.map((e) => e.group))) {
    const t = Math.max(0, ...ents.filter((e) => e.group === pkg).map((e) => e.item.backup || 0));
    const name = ents.find((e) => e.group === pkg).groupLabel;
    if (!t) return `No ${name} chat backup on the phone yet, so only photos and files would come across. To include the chats, ${how}`;
    if (Date.now() - t > 26 * 3600e3)
      return `The newest ${name} chat backup is from ${new Date(t).toLocaleString("en-AU", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" })}: messages since then won't come across. For today's messages, ${how}`;
  }
  return "";
}

const SMART_SWITCH = "com.sec.android.easyMover";
const bothSamsung = () => S.src?.kind === "android" && S.dst?.kind === "android" &&
  /samsung/i.test(S.src.phone.info.maker) && /samsung/i.test(S.dst.phone.info.maker);

/** Samsung → Samsung: what's inside apps (logins, settings) needs Smart Switch. */
function smartSwitchCard() {
  const out = el("p", { className: "hint ss-out" });
  const btn = el("button", { className: "small primary" }, "Open Smart Switch on both phones");
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    const said = [];
    for (const [who, side] of [["old", S.src], ["new", S.dst]]) {
      const p = side?.phone;
      if (!p) continue;
      try {
        if (await p.isInstalled(SMART_SWITCH)) { await p.launch(SMART_SWITCH); said.push(`open on the ${who} phone`); }
        else { await p.openStore(SMART_SWITCH); said.push(`not on the ${who} phone: its store page is open there, install it`); }
      } catch (e) { said.push(`couldn't open it on the ${who} phone (${e.message})`); }
    }
    out.textContent = `Smart Switch: ${said.join("; ")}.`;
    btn.disabled = false;
  });
  return el("div", { className: "cat ss" },
    el("div", { className: "cat-top" }, el("span", { className: "title" }, "Samsung to Samsung: app logins and app data"), btn),
    el("p", { className: "what" },
      "What's inside apps (logins, app settings, game progress) can only be moved by Samsung's own Smart Switch: Android doesn't let anything else read it. ",
      "Old phone: ", el("b", {}, "Send data → Wireless"), ". New phone: ", el("b", {}, "Receive data → Galaxy/Android → Wireless"),
      ". Keep both unlocked and close together. Do it first, then copy the rest here: anything already on the new phone is skipped."),
    out);
}

function pickNote(c) {
  const src = S.src.kind, dst = S.dst?.kind;
  if (c === "photos") return "Tap a picture to tick or untick it. Shift-click ticks a run of them. Tick a month or a folder to take all of it.";
  if (c === "contacts" && src === "android" && dst === "android") return "Contacts marked \"In Google\" come back by themselves when the customer signs in to Google on the new phone, so they start unticked.";
  if (c === "apps" && src === "android" && dst === "android") return "Play Store apps start unticked: they're better installed fresh from the Play Store. Only the app is copied, not its logins or data.";
  if (c === "apps") return "Becomes a list of the apps with store links, to install them again on the new phone.";
  if (c === "messages") return "Each row is one conversation; all its messages are copied.";
  if (c === "whatsapp") return "The chat backup is what brings the chats back; the rest is WhatsApp's photos, videos, voice messages and documents. Untick any you don't need (old videos are often the biggest).";
  return "";
}

// ------------------------------------------------------------ running

const result = (cat, text, kind = "ok") => {
  S.results.push({ cat, text, kind });
  renderResults($("#results"));
};
const LABEL = { ...TITLES, clone: "Whole iPhone", iphone: "On the iPhone", error: "Problem" };
function renderResults(ul) {
  ul.replaceChildren(...S.results.map((r) =>
    el("li", { className: r.kind }, el("b", {}, (LABEL[r.cat] || r.cat) + ": "), r.text)));
}

function askPassword(msg) {
  return new Promise((res) => {
    $("#pw-text").textContent = msg;
    $("#pw-in").value = "";
    const d = $("#pw");
    const done = (v) => { d.close(); $("#pw-go").onclick = $("#pw-skip").onclick = null; res(v); };
    $("#pw-go").onclick = () => done($("#pw-in").value);
    $("#pw-skip").onclick = () => done("");
    d.showModal();
  });
}

function makeUi(signal) {
  let base = 0, span = 100;
  return {
    signal,
    phase(from, to) { base = from; span = to - from; },
    fraction(f) { $("#pbar").style.width = `${Math.min(100, base + span * Math.max(0, Math.min(1, f)))}%`; },
    step(t) { $("#prog-step").textContent = t; },
    ask(t) { $("#prog-ask").hidden = !t; $("#prog-ask").textContent = t || ""; },
    helperJob(j) {
      this.step(j.stage || "");
      this.ask(j.ask || "");
      this.fraction((j.progress || 0) / 100);
    },
    askPassword,
  };
}

async function start() {
  const src = S.src.kind, dst = S.dst.kind;
  if (cloneOffered(src, dst) && S.src.dev && S.dst.dev &&
      $("input[name=mode]:checked")?.value === "clone") return startClone();
  if (src === "iphone" && !S.inv) return readIphone();
  const cats = plan().map((x) => x.cat);
  if (!cats.length) { status("Choose at least one thing to copy.", "error"); return; }
  const pick = (c) => chosen(c, S.inv[c], S.sel[c]);

  S.running = true;
  S.results = [];
  S.started = Date.now();
  S.abort = new AbortController();
  const ui = makeUi(S.abort.signal);
  for (const id of ["what", "done"]) $(`#${id}`).hidden = true;
  $("#prog").hidden = false;
  $("#prog-title").textContent = `Copying from ${S.src.name} to ${S.dst.name}`;
  $("#cancel").hidden = false;
  document.querySelectorAll(".choice").forEach((b) => { b.disabled = true; });
  track("transfer");
  const from = S.src.name;

  const source = S.srcObj;
  let sink;
  try {
    if (dst === "android") sink = new AndroidSink(S.dst.phone);
    else if (dst === "folder") {
      await S.dst.target.useTop?.(`${from} ${new Date().toISOString().slice(0, 10)}`);
      sink = new FolderSink(S.dst.target);
    } else {
      sink = new LinkSink(null);
      await openLink(sink, from);
    }
    S.sink = sink;
    S.source = source;

    ui.phase(0, 100);

    // 1. Files (photos, music, downloads): streamed one by one.
    const fileCats = cats.filter((c) => ["photos", "whatsapp", "music", "files"].includes(c));
    const lists = {};
    let totalBytes = 0, doneBytes = 0;
    for (const c of fileCats) {
      lists[c] = c === "whatsapp" ? pick(c).flatMap((part) => part.files) : pick(c);
      totalBytes += lists[c].reduce((n, f) => n + f.size, 0);
    }
    if (dst === "android" && totalBytes) {
      const free = await S.dst.phone.freeBytes();
      if (free && free < totalBytes + 500e6)
        throw new Error(`The new phone has ${humanSize(free)} free, but this needs about ${humanSize(totalBytes)}. Untick something or free up space.`);
    }
    // Speed graph and time left (not when sending to an iPhone: that happens
    // later, as the iPhone asks for each batch).
    $("#prog-graph").hidden = $("#prog-stats").hidden = true;
    let meter = null;
    if (totalBytes && dst !== "iphone") {
      meter = new SpeedMeter({ canvas: $("#prog-graph"), stats: $("#prog-stats"), total: totalBytes });
      $("#prog-graph").hidden = $("#prog-stats").hidden = false;
      meter.start();
      S.meter = meter;
    }
    const dataWeight = 0.1;
    for (const c of fileCats) {
      const items = lists[c] || [];
      // WhatsApp onto an Android phone: install it first, so its folder is its own.
      const waSetup = c === "whatsapp" && items.length && sink.whatsappPrepare;
      const waCopied = {};
      if (waSetup) {
        await sink.whatsappPrepare(pick(c), S.src.phone, (S.inv.apps || []).map((e) => e.item), ui);
      }
      if (!items.length) { if (!S.results.some((r) => r.cat === c)) result(c, "Nothing found.", "ok"); continue; }
      let copied = 0, skipped = 0;
      const failed = [];
      for (const [i, it] of items.entries()) {
        if (ui.signal.aborted) break;
        ui.step(`${TITLES[c]}: ${i + 1} of ${items.length} — ${it.name}`);
        const before = meter?.done || 0;
        try {
          const r = await sink.file(meter ? { ...it, open: (o) => meter.wrap(it.open(o)) } : it, source.kind);
          if (r === "skipped") skipped++; else copied++;
          if (c === "whatsapp") { const pk = it.rel.split("/")[2]; waCopied[pk] = (waCopied[pk] || 0) + 1; }
        } catch (e) {
          failed.push(`${it.name} (${e?.message || e})`);
          if (/full|ENOSPC|No space/i.test(String(e?.message))) { failed.push("…stopped: the destination is full"); break; }
          if (!S.dst || !S.src) { failed.push("…stopped: a phone was unplugged"); break; }
        }
        doneBytes += it.size;
        // Skipped, failed or converted files still move the graph along by their size.
        if (meter) meter.skip(Math.max(0, it.size - (meter.done - before)));
        ui.fraction((doneBytes / Math.max(1, totalBytes)) * (1 - dataWeight));
      }
      const verb = dst === "iphone" ? "ready on the iPhone" : "copied";
      if (!waSetup) result(c, `${plural(copied, "file")} ${verb}` + (skipped ? `, ${skipped.toLocaleString()} already there` : "") +
        (failed.length ? `, ${failed.length} failed: ${failed.slice(0, 5).join("; ")}${failed.length > 5 ? "…" : ""}` : "") +
        (ui.signal.aborted ? " (stopped)" : "") + ".", failed.length || ui.signal.aborted ? "warn" : "ok");
      sink.note?.(c, `${copied + skipped} files`);
      if (waSetup) {
        const w = await sink.whatsappFinish(waCopied);
        result(c, w.text + (failed.length ? ` ${failed.length} file${failed.length === 1 ? "" : "s"} couldn't be copied: ` +
          `${failed.slice(0, 5).join("; ")}${failed.length > 5 ? "…" : ""}` : "") + (ui.signal.aborted ? " (stopped)" : ""), "warn");
      }
    }

    meter?.stop();

    // 2. Contacts, messages, calls, calendar, apps.
    const dataCats = cats.filter((c) => !fileCats.includes(c));
    for (const [k, c] of dataCats.entries()) {
      if (ui.signal.aborted) break;
      ui.fraction(1 - dataWeight + (k / dataCats.length) * dataWeight);
      ui.step(`${TITLES[c]}…`);
      try {
        let r;
        if (c === "contacts") {
          const list = pick(c);
          const held = src === "android" && dst === "android"
            ? S.inv.contacts.filter((e) => e.item.synced && !S.sel.contacts.has(e.key)).length : 0;
          r = list.length ? await sink.contacts(list, ui) : { text: "No contacts to copy." };
          if (held) r.text += ` ${plural(held, "contact")} in the Google account ${held === 1 ? "was" : "were"} left out: they come back when the customer signs in to Google.`;
        } else if (c === "messages") {
          const list = pick(c);
          r = list.length ? await sink.messages(list, from, source) : { text: "No messages found." };
        } else if (c === "calls") {
          const list = pick(c);
          r = list.length ? await sink.calls(list, from) : { text: "No calls found." };
        } else if (c === "calendar") {
          const cal = { synced: S.extra.calSynced };
          let events = pick(c);
          if (dst === "iphone" && src === "iphone") events = events.filter((e) => e.store === "On my iPhone");
          r = events.length ? await sink.calendar(events, from) : { text: "No events kept on the phone itself." };
          if (cal.synced?.length) {
            r.text += src === "iphone" && dst !== "iphone"
              ? ` Includes the events from ${cal.synced.join(", ")}.`
              : ` Calendars in ${cal.synced.join(", ")} come back by signing in to that account on the new phone.`;
          }
        } else if (c === "apps") {
          const apps = pick(c);
          if (src === "android" && dst === "android") {
            r = apps.length ? await sink.installApps(apps, S.src.phone, ui) : { text: "No apps picked." };
          } else {
            r = await sink.appList(apps, from, src === "iphone" ? "ios" : "android");
          }
        }
        result(c, r.text, r.warn ? "warn" : "ok");
        sink.note?.(c, r.text);
      } catch (e) {
        result(c, e?.message || String(e), "err");
      }
    }
    ui.fraction(1);
    ui.step("");
    if (dst !== "iphone") await sink.finish?.(from);
    if (dst === "iphone") {
      S.manifestReady = true;
      sendManifest();
      $("#prog").hidden = true;
      $("#qr-sent").textContent = `${sink.items.size} items ready. Tap Save on the iPhone for each group.`;
      return;          // finishes when the tech presses "Finished on the iPhone"
    }
    await source.finish();
    finish(ui.signal.aborted ? "Stopped" : "Done");
  } catch (e) {
    result("error", e?.message || String(e), "err");
    try { await source.finish(); } catch { /* */ }
    finish("Stopped with a problem");
  }
}

async function startClone() {
  const from = S.src, to = S.dst;
  $("#cc-to").textContent = to.name;
  const ok = await new Promise((res) => {
    const d = $("#confirm-clone");
    $("#cc-go").onclick = () => { d.close(); res(true); };
    $("#cc-no").onclick = () => { d.close(); res(false); };
    d.showModal();
  });
  if (!ok) return;
  S.running = true;
  S.results = [];
  S.started = Date.now();
  S.abort = new AbortController();
  const ui = makeUi(S.abort.signal);
  $("#what").hidden = true;
  $("#prog").hidden = false;
  $("#prog-title").textContent = `Copying the whole iPhone: ${from.name} → ${to.name}`;
  track("transfer");
  let password = "";
  try {
    for (;;) {
      const { job } = await ios.startClone(from.dev.udid, to.dev.udid, password);
      S.cloneJob = job;
      const j = await ios.waitJob(job, (x) => ui.helperJob(x));
      if (j.state === "needs_password") {
        password = await askPassword(j.message);
        if (!password) throw new Error("Stopped: the old iPhone's backup password is needed.");
        continue;
      }
      if (j.state !== "done") throw new Error(j.message || `The copy ${j.state}.`);
      result("clone", `Everything from ${from.name} is on ${to.name}. It restarts and then finishes downloading apps over Wi-Fi (keep it on Wi-Fi and charging).` +
        (j.message ? ` ${j.message}` : ""), j.message ? "warn" : "ok");
      break;
    }
    finish("Done");
  } catch (e) {
    result("clone", e.message, "err");
    finish("Stopped with a problem");
  }
}

// ------------------------------------------------------------ the iPhone link

async function openLink(sink, from) {
  const { room, key, url } = await createRoom();
  $("#qr").hidden = false;
  const qr = qrcode(0, "M");
  qr.addData(url);
  qr.make();
  $("#qr-img").innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
  $("#qr-img").dataset.url = url;         // read by the test harness
  $("#qr-state").textContent = "Waiting for the iPhone to scan the code…";
  const link = new Link({
    room, role: "a", key,
    onState: (s, detail) => {
      const st = $("#qr-state");
      st.className = "status " + (s === "error" ? "error" : s === "connecting" ? "" : "ok");
      st.textContent = s === "direct" ? "iPhone connected over Wi-Fi."
        : s === "relay" ? "iPhone connected through the internet (slower — the Wi-Fi keeps devices apart, or the iPhone is on mobile data)."
        : s === "connecting" ? "iPhone found, connecting…"
        : s === "error" ? (detail || "Lost the iPhone.") : "Closed.";
    },
    onJson: (m) => {
      if (m.op === "list" || m.op === "linked") return sendManifest();
      return sink.handle(m);
    },
  });
  sink.link = link;
  sink.onProgress = (n, total) => {
    $("#qr-sent").textContent = `${n} of ${total} saved on the iPhone.`;
  };
  S.link = link;
  await link.start();
}

function sendManifest() {
  if (S.manifestReady && S.link && S.link.mode !== "connecting") S.link.json(S.sink.manifest(S.src.name));
}

async function finishLink() {
  const n = S.sink?.sent.size || 0, total = S.sink?.items.size || 0;
  result("iphone", `${n} of ${total} items saved on the iPhone.`, n < total ? "warn" : "ok");
  await S.link?.close().catch(() => {});
  await S.source?.finish().catch(() => {});
  $("#qr").hidden = true;
  finish(n < total ? "Finished (not everything was saved on the iPhone)" : "Done");
}

// ------------------------------------------------------------ done, report

function finish(title) {
  if (S.meter?.timer) S.meter.stop();
  S.running = false;
  S.ended = Date.now();
  $("#prog").hidden = true;
  $("#done").hidden = false;
  $("#done-title").textContent = title;
  renderResults($("#done-results"));
  $("#checklist").replaceChildren(...checklist(S.src?.kind || "android", S.dst?.kind || "folder")
    .map((h) => { const li = el("li"); li.innerHTML = h; return li; }));
  document.querySelectorAll(".choice").forEach((b) => { b.disabled = false; });
  status("");
}

function reportHtml() {
  const rows = S.results.map((r) => `<li class="${r.kind}"><b>${esc(LABEL[r.cat] || r.cat)}:</b> ${esc(r.text)}</li>`).join("");
  const list = checklist(S.src?.kind || "android", S.dst?.kind || "folder").map((h) => `<li>${h}</li>`).join("");
  const d = new Date(S.started || Date.now());
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Phone transfer ${esc(d.toISOString().slice(0, 10))}</title><style>body{font:15px/1.5 system-ui,sans-serif;max-width:760px;margin:24px auto;padding:0 16px;color:#101828}
li{margin:6px 0}.ok::marker{color:#067647}.warn::marker{color:#b54708}.err::marker{color:#b42318}h1{font-size:22px}</style></head><body>
<h1>Phone data transfer</h1><p>${esc(d.toLocaleString("en-AU", { dateStyle: "long", timeStyle: "short" }))} · from <b>${esc(S.src?.name || "")}</b> to <b>${esc(S.dst?.name || "")}</b></p>
<h2>What was copied</h2><ul>${rows}</ul><h2>Still to do</h2><ul>${list}</ul>
<p style="color:#667085;font-size:13px">Nothing was uploaded: data went straight from one device to the other through this computer${S.dst?.kind === "iphone" ? " (and, encrypted, over the shop's Wi-Fi to the iPhone)" : ""}.</p></body></html>`;
}

function downloadReport() {
  const a = el("a", { href: URL.createObjectURL(new Blob([reportHtml()], { type: "text/html" })),
                      download: `phone-transfer-${new Date().toISOString().slice(0, 10)}.html` });
  document.body.append(a);
  a.click();
  a.remove();
}

function again() {
  $("#done").hidden = true;
  S.results = [];
  S.manifestReady = false;
  S.link = S.sink = S.source = null;
  // An iPhone's copy was deleted from this computer when it finished: read it again.
  if (S.src?.kind === "iphone") resetInventory();
  else S.srcObj = S.srcObj || (S.src && new AndroidSource(S.src.phone));
  refreshWhat();
}

// ------------------------------------------------------------ start up

function init() {
  if (new URLSearchParams(location.search).has("r")) { startReceive(); return; }
  if (!navigator.usb && !T.manager) $("#nobrowser").hidden = false;
  for (const which of ["from", "to"]) {
    for (const b of document.querySelectorAll(`#${which} .choice`))
      b.addEventListener("click", () => choose(which, b.dataset.kind));
  }
  $("#helper-retry").addEventListener("click", () => S._retry?.());
  $("#start").addEventListener("click", () => start());
  $("#rescan").addEventListener("click", () => {
    if (S.running || S.scanning) return;
    if (S.srcObj?.job) S.srcObj.finish().catch(() => {});
    resetInventory();
    refreshWhat();
  });
  $("#scan-cancel").addEventListener("click", () => {
    S.abort?.abort();
    if (S.srcObj?.job) iphone.cancelJob(S.srcObj.job).catch(() => {});
    $("#scan-title").textContent = "Stopping…";
  });
  $("#cancel").addEventListener("click", () => {
    S.abort?.abort();
    if (S.cloneJob) ios.cancelJob(S.cloneJob).catch(() => {});
    if (S.source?.job) ios.cancelJob(S.source.job).catch(() => {});
    $("#cancel").hidden = true;
    $("#prog-step").textContent = "Stopping after the current item…";
  });
  $("#qr-finish").addEventListener("click", finishLink);
  $("#report").addEventListener("click", downloadReport);
  $("#again").addEventListener("click", again);
  document.addEventListener("change", (e) => {
    if (e.target.name === "mode") refreshWhat();
  });
  window.addEventListener("beforeunload", (e) => {
    if (S.running) { e.preventDefault(); e.returnValue = ""; }
  });
  window.__ready = true;
}

init();
