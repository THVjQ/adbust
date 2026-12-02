// adbust data transfer (/data): copy photos, contacts, messages and more
// between Android phones, iPhones and a USB drive. Unlisted page.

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
  survey: null,                // Android source counts
  apps: null,                  // Android source apps (for app picking)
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
    if (h && !h.outdated) $("#helper-badge").hidden = false;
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
  if (key === "src") { S.survey = null; S.apps = null; }
  if (cur?.kind === "android") await cur.phone.close().catch(() => {});
}

function onGone(key) {
  const cur = S[key];
  if (!cur) return;
  const which = key === "src" ? "from" : "to";
  if (S.running) status(`The ${key === "src" ? "old" : "new"} phone was unplugged. Plug it back in, pick it again and press Start: things already copied are skipped.`, "error");
  S[key] = null;
  markChoice(which, "");
  showDev(which, "<b>Unplugged</b>");
  refreshWhat();
}

// ------------------------------------------------------------ what to copy

async function survey() {
  const p = S.src.phone;
  const out = {};
  const count = async (uri) => (await p.query(uri, ["_id"])).length;
  for (const c of ["photos", "music", "files"]) {
    try {
      const l = await p.listFiles(c);
      out[c] = { n: l.length, size: l.reduce((n, f) => n + f.size, 0) };
    } catch { out[c] = null; }
  }
  for (const [c, uri] of [["contacts", "content://com.android.contacts/contacts"],
                          ["messages", "content://sms"], ["calls", "content://call_log/calls"]]) {
    try { out[c] = { n: await count(uri) }; } catch (e) { out[c] = { err: e.code === "denied" ? "not readable on this phone" : "couldn't read" }; }
  }
  try { out.calendar = { n: (await p.calendar()).events.length }; } catch { out.calendar = null; }
  return out;
}

async function refreshWhat() {
  const ready = S.src && S.dst;
  $("#what").hidden = !ready;
  if (!ready) return;
  const src = S.src.kind, dst = S.dst.kind;
  const canClone = cloneOffered(src, dst) && !!S.src.dev && !!S.dst.dev;
  $("#clone").hidden = !canClone;
  const cloneMode = canClone && $("input[name=mode]:checked")?.value === "clone";
  $("#cats").hidden = cloneMode;
  if (src === "android" && !S.survey) {
    $("#what-hint").textContent = "Counting what's on the old phone…";
    $("#start").disabled = true;
    try { S.survey = await survey(); } catch { S.survey = {}; }
    $("#start").disabled = false;
  }
  $("#what-hint").textContent = src === "iphone" && !cloneMode
    ? "Contacts, messages, calls and calendar come from an iPhone backup the helper makes (and deletes afterwards): it can take 10–40 minutes and the iPhone may ask for its passcode."
    : "";
  const def = new Set(defaults(src, dst));
  const box = $("#cats");
  const prev = new Map([...box.querySelectorAll("input[data-cat]")].map((i) => [i.dataset.cat, i.checked]));
  box.replaceChildren();
  for (const c of CATS) {
    const cap = capability(src, dst, c);
    const sv = S.survey?.[c];
    const count = sv?.err ? sv.err : sv ? `${sv.n.toLocaleString()}${sv.size ? ` · ${humanSize(sv.size)}` : ""}` : "";
    const input = el("input", { type: "checkbox", disabled: cap.can === "no" || sv?.n === 0 || !!sv?.err });
    input.dataset.cat = c;
    input.checked = !input.disabled && (prev.has(c) ? prev.get(c) : def.has(c));
    const word = { yes: "", partial: "Partly: ", no: "Can't: " }[cap.can];
    const row = el("label", { className: `row${cap.can === "no" ? " no" : ""}` }, input,
      el("span", { className: "title" }, TITLES[c], count ? el("span", { className: "muted" }, ` (${count})`) : null),
      el("span", { className: "what" }, word ? el("b", { className: `cap${cap.can}` }, word) : null, cap.note));
    box.append(row);
    if (c === "contacts" && src === "android" && dst === "android") {
      const g = el("input", { type: "checkbox", id: "with-synced" });
      box.append(el("label", { className: "row sub" }, g, el("span", { className: "what" },
        "Also copy contacts that are in a Google account (only if the customer won't sign in to that account on the new phone)")));
    }
    if (c === "apps" && src === "android" && dst === "android") {
      input.addEventListener("change", () => renderApps(input.checked));
      if (input.checked) renderApps(true);
    }
  }
}

async function renderApps(show) {
  let box = $("#applist");
  if (!show) { box?.remove(); return; }
  if (!box) {
    box = el("div", { id: "applist", className: "applist" }, el("p", { className: "hint" }, "Reading the apps…"));
    $("#cats").append(box);
  }
  if (!S.apps) {
    try { S.apps = await S.src.phone.apps(); } catch (e) { box.replaceChildren(el("p", { className: "hint" }, `Couldn't list the apps: ${e.message}`)); return; }
  }
  box.replaceChildren(el("p", { className: "hint" }, "Ticked: apps that didn't come from the Play Store (they can't simply be downloaded again). Play Store apps are better installed fresh from the Play Store."));
  for (const a of S.apps.sort((x, y) => (x.label || x.id).localeCompare(y.label || y.id))) {
    const fromPlay = a.installer === "com.android.vending";
    const i = el("input", { type: "checkbox", checked: !fromPlay });
    i.dataset.app = a.id;
    box.append(el("label", { className: "row" }, i, el("span", { className: "title" }, a.label || a.id),
      el("span", { className: "what" }, `${humanSize(a.size)}${fromPlay ? " · Play Store" : a.installer ? ` · from ${a.installer}` : " · installed by hand"}`)));
  }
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
  const cats = [...document.querySelectorAll("#cats input[data-cat]:checked")].map((i) => i.dataset.cat);
  if (!cats.length) { status("Tick at least one thing to copy.", "error"); return; }
  const withSynced = $("#with-synced")?.checked;
  const pickedApps = new Set([...document.querySelectorAll("#applist input[data-app]:checked")].map((i) => i.dataset.app));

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

  const source = src === "android" ? new AndroidSource(S.src.phone) : new IPhoneSource(S.src.dev);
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

    // 1. iPhone: the helper copies everything off first.
    if (src === "iphone") {
      ui.phase(0, 50);
      ui.step("Starting on the iPhone…");
      await source.prepare(cats, ui);
      ui.ask("");
    }
    ui.phase(src === "iphone" ? 50 : 0, 100);

    // 2. Files (photos, music, downloads): streamed one by one.
    const fileCats = cats.filter((c) => ["photos", "music", "files"].includes(c));
    const lists = {};
    let totalBytes = 0, doneBytes = 0;
    for (const c of fileCats) {
      ui.step(`Listing ${TITLES[c].toLowerCase()}…`);
      try {
        lists[c] = await source.files(c);
        totalBytes += lists[c].reduce((n, f) => n + f.size, 0);
      } catch (e) {
        result(c, e.message, "err");
      }
    }
    if (dst === "android" && totalBytes) {
      const free = await S.dst.phone.freeBytes();
      if (free && free < totalBytes + 500e6)
        throw new Error(`The new phone has ${humanSize(free)} free, but this needs about ${humanSize(totalBytes)}. Untick something or free up space.`);
    }
    const dataWeight = 0.1;
    for (const c of fileCats) {
      const items = lists[c] || [];
      if (!items.length) { if (!S.results.some((r) => r.cat === c)) result(c, "Nothing found.", "ok"); continue; }
      let copied = 0, skipped = 0;
      const failed = [];
      for (const [i, it] of items.entries()) {
        if (ui.signal.aborted) break;
        ui.step(`${TITLES[c]}: ${i + 1} of ${items.length} — ${it.name}`);
        try {
          const r = await sink.file(it, source.kind);
          if (r === "skipped") skipped++; else copied++;
        } catch (e) {
          failed.push(`${it.name} (${e?.message || e})`);
          if (/full|ENOSPC|No space/i.test(String(e?.message))) { failed.push("…stopped: the destination is full"); break; }
          if (!S.dst || !S.src) { failed.push("…stopped: a phone was unplugged"); break; }
        }
        doneBytes += it.size;
        ui.fraction((doneBytes / Math.max(1, totalBytes)) * (1 - dataWeight));
      }
      const verb = dst === "iphone" ? "ready on the iPhone" : "copied";
      result(c, `${plural(copied, "file")} ${verb}` + (skipped ? `, ${skipped.toLocaleString()} already there` : "") +
        (failed.length ? `, ${failed.length} failed: ${failed.slice(0, 5).join("; ")}${failed.length > 5 ? "…" : ""}` : "") +
        (ui.signal.aborted ? " (stopped)" : "") + ".", failed.length || ui.signal.aborted ? "warn" : "ok");
      sink.note?.(c, `${copied + skipped} files`);
    }

    // 3. Contacts, messages, calls, calendar, apps.
    const dataCats = cats.filter((c) => !fileCats.includes(c));
    for (const [k, c] of dataCats.entries()) {
      if (ui.signal.aborted) break;
      ui.fraction(1 - dataWeight + (k / dataCats.length) * dataWeight);
      ui.step(`${TITLES[c]}…`);
      try {
        let r;
        if (c === "contacts") {
          let list = await source.contacts();
          let held = 0;
          if (src === "android" && dst === "android" && !withSynced) {
            held = list.filter((x) => x.synced).length;
            list = list.filter((x) => !x.synced);
          }
          r = list.length ? await sink.contacts(list, ui) : { text: "No contacts to copy." };
          if (held) r.text += ` ${plural(held, "contact")} in the Google account ${held === 1 ? "wasn't" : "weren't"} copied: they come back when the customer signs in to Google.`;
        } else if (c === "messages") {
          const list = await source.messages();
          r = list.length ? await sink.messages(list, from, source) : { text: "No messages found." };
        } else if (c === "calls") {
          const list = await source.calls();
          r = list.length ? await sink.calls(list, from) : { text: "No calls found." };
        } else if (c === "calendar") {
          const cal = await source.calendar();
          let events = cal.events;
          if (dst === "iphone" && src === "iphone") events = events.filter((e) => e.store === "On my iPhone");
          r = events.length ? await sink.calendar(events, from) : { text: "No events kept on the phone itself." };
          if (cal.synced?.length) {
            r.text += src === "iphone" && dst !== "iphone"
              ? ` Includes the events from ${cal.synced.join(", ")}.`
              : ` Calendars in ${cal.synced.join(", ")} come back by signing in to that account on the new phone.`;
          }
        } else if (c === "apps") {
          if (src === "android" && dst === "android") {
            const apps = (S.apps || await source.apps()).filter((a) => pickedApps.has(a.id));
            r = apps.length ? await sink.installApps(apps, S.src.phone, ui) : { text: "No apps picked." };
          } else {
            const apps = await source.apps();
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
  if (S.src?.kind === "android") S.survey = null;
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
