// The phone's side (Safari on the new iPhone, after scanning the QR code).
// Asks the PC for items in batches and hands each batch to the share sheet,
// whose "Save N Images" puts photos and videos into the Photos app. Contacts
// and calendar files open in iOS's own "Add All" screens.

import { importKey, Link } from "./link.js";
import { humanSize } from "./formats.js";

const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) if (k != null) n.append(k);
  return n;
};

const GROUPS = [
  ["photos", "Photos & videos", "Save to Photos"],
  ["contacts", "Contacts", "Add contacts"],
  ["calendar", "Calendar", "Add events"],
  ["messages", "Messages (readable copy)", "Save to Files"],
  ["music", "Music & audio", "Save to Files"],
  ["files", "Files", "Save to Files"],
  ["apps", "App list", "Save to Files"],
];
const BATCH_ITEMS = 20;
const BATCH_BYTES = 200 * 1024 * 1024;

export function startReceive() {
  const room = new URLSearchParams(location.search).get("r") || "";
  const keyText = location.hash.slice(1);
  document.body.classList.add("rx-mode");
  for (const n of document.querySelectorAll("[data-pc]")) n.hidden = true;
  $("#rx").hidden = false;
  if (!/^[A-Za-z0-9_-]{22}$/.test(room) || keyText.length < 40) {
    setStatus("This link is incomplete. Scan the QR code on the computer again.", "error");
    return;
  }
  const st = {
    items: [], byId: new Map(), done: new Set(), from: "",
    incoming: new Map(),   // id -> {parts, got, meta}
    waiters: new Map(),    // id -> resolve(File|Error)
    batch: null,           // {group, ids, files}
    link: null,
  };
  window.__rx = st;        // for the test harness

  importKey(keyText).then(async (key) => {
    st.link = new Link({
      room, role: "b", key,
      onState: (s, detail) => {
        if (s === "connecting") setStatus("Connecting to the computer…");
        else if (s === "direct") setStatus("Connected over Wi-Fi.", "ok");
        else if (s === "relay") setStatus("Connected (through the internet, slower: the Wi-Fi keeps devices apart).", "ok");
        else if (s === "error") setStatus(detail || "The link was lost. Scan the QR code again.", "error");
        else if (s === "closed") setStatus("The computer has finished. You can close this page.", "ok");
      },
      onJson: (m) => onJson(st, m),
      onBinary: (h, bin) => {
        const f = st.incoming.get(h.id);
        if (!f) return;
        f.parts.push(bin.slice());
        f.got += bin.length;
        progressOf(st);
      },
    });
    await st.link.start();
  }).catch(() => setStatus("This link is damaged. Scan the QR code on the computer again.", "error"));
}

function setStatus(text, kind = "") {
  const s = $("#rx-status");
  s.textContent = text;
  s.className = `status ${kind}`;
}

function onJson(st, m) {
  if (m.op === "ready") {
    st.link.json({ op: "list" });
  } else if (m.op === "manifest") {
    st.from = m.from || "";
    st.items = m.items || [];
    st.byId = new Map(st.items.map((i) => [i.id, i]));
    render(st);
  } else if (m.op === "file") {
    st.incoming.set(m.id, { parts: [], got: 0, meta: m });
  } else if (m.op === "eof") {
    const f = st.incoming.get(m.id);
    st.incoming.delete(m.id);
    const meta = st.byId.get(m.id) || f?.meta || {};
    const file = new File(f?.parts || [], meta.name || "file", {
      type: meta.mime || "application/octet-stream", lastModified: meta.date || Date.now() });
    st.waiters.get(m.id)?.(file);
  } else if (m.op === "fail") {
    st.incoming.delete(m.id);
    st.waiters.get(m.id)?.(new Error(m.msg || "failed"));
  } else if (m.op === "bye") {
    setStatus("The computer has finished. You can close this page.", "ok");
  }
}

function progressOf(st) {
  const b = st.batch;
  if (!b || !b.total) return;
  let got = b.doneBytes;
  for (const id of b.ids) got += st.incoming.get(id)?.got || 0;
  const pct = Math.min(100, Math.round((got / b.total) * 100));
  const bar = $(`#rx-${b.group} .pbar > div`);
  if (bar) bar.style.width = pct + "%";
}

/** Ask the PC for these items; resolves with Files (or Errors) in order. */
async function fetchItems(st, group, ids) {
  const total = ids.reduce((n, id) => n + (st.byId.get(id)?.size || 0), 0);
  st.batch = { group, ids, total, doneBytes: 0 };
  const files = await Promise.all(ids.map((id) => new Promise((res) => {
    st.waiters.set(id, (f) => {
      st.waiters.delete(id);
      if (!(f instanceof Error)) st.batch.doneBytes += f.size;
      res(f);
    });
  })).concat([st.link.json({ op: "get", ids })]));
  files.pop();
  return files;
}

function nextBatch(st, group) {
  const left = st.items.filter((i) => i.group === group && !st.done.has(i.id));
  const ids = [];
  let bytes = 0;
  for (const it of left) {
    if (ids.length && (ids.length >= BATCH_ITEMS || bytes + it.size > BATCH_BYTES)) break;
    ids.push(it.id);
    bytes += it.size;
  }
  return ids;
}

function render(st) {
  const box = $("#rx-groups");
  box.replaceChildren();
  $("#rx-from").textContent = st.from ? `From ${st.from}` : "";
  for (const [g, title, verb] of GROUPS) {
    const items = st.items.filter((i) => i.group === g);
    if (!items.length) continue;
    const done = items.filter((i) => st.done.has(i.id)).length;
    const size = items.reduce((n, i) => n + i.size, 0);
    const card = el("div", { className: "card rx-card", id: `rx-${g}` },
      el("h2", {}, title, " ", el("span", { className: "count" }, `${done} of ${items.length}`)),
      el("p", { className: "hint" }, humanSize(size)),
      el("div", { className: "pbar" }, el("div", { style: `width:${Math.round((done / items.length) * 100)}%` })));
    const btn = el("button", { className: "primary big" }, done >= items.length ? "Done ✓" : verb);
    btn.disabled = done >= items.length;
    btn.addEventListener("click", () => act(st, g, btn));
    card.append(btn, el("p", { className: "hint rx-note" }));
    box.append(card);
  }
  if (!box.children.length) box.append(el("p", { className: "hint" }, "Nothing has been sent yet."));
}

async function act(st, group, btn) {
  const note = $(`#rx-${group} .rx-note`);
  // A batch already downloaded and waiting for the tap that saves it.
  if (st.batch?.group === group && st.batch.files) return save(st, group, btn, note);
  const ids = nextBatch(st, group);
  if (!ids.length) return;
  btn.disabled = true;
  btn.textContent = `Getting ${ids.length} item${ids.length > 1 ? "s" : ""}…`;
  note.textContent = "";
  const got = await fetchItems(st, group, ids);
  const files = got.filter((f) => f instanceof File);
  const failed = got.length - files.length;
  st.batch.files = files;
  st.batch.okIds = ids.filter((_, i) => got[i] instanceof File);
  if (failed) note.textContent = `${failed} couldn't be copied.`;
  btn.disabled = false;
  // Saving needs a fresh tap (iOS only opens the share sheet from a tap).
  btn.textContent = group === "photos" ? `Tap to save ${files.length} to Photos`
    : group === "contacts" ? "Tap to open the contacts"
    : group === "calendar" ? "Tap to open the events" : `Tap to save ${files.length} to Files`;
  btn.classList.add("pulse");
}

async function save(st, group, btn, note) {
  const { files, okIds } = st.batch;
  btn.classList.remove("pulse");
  try {
    if ((group === "contacts" || group === "calendar") && files.length === 1) {
      // iOS shows its own "Add All Contacts" / "Add All" screen for these.
      const url = URL.createObjectURL(files[0]);
      const w = window.open(url, "_blank");
      if (!w) location.href = url;
      note.textContent = group === "contacts"
        ? "Tap \"Add All Contacts\" (then \"Create New Contacts\"). If nothing opened, tap the button again."
        : "Tap \"Add All\". If nothing opened, tap the button again.";
    } else if (navigator.canShare?.({ files })) {
      await navigator.share({ files });
    } else {
      for (const f of files) {
        const a = el("a", { href: URL.createObjectURL(f), download: f.name });
        document.body.append(a);
        a.click();
        a.remove();
      }
    }
  } catch (e) {
    if (e?.name === "AbortError") {
      btn.textContent = "Not saved — tap to try again";
      return;
    }
    note.textContent = `Couldn't save: ${e?.message || e}`;
    return;
  }
  for (const id of okIds) st.done.add(id);
  st.link.json({ op: "saved", ids: okIds });
  st.batch = null;
  render(st);
  const left = nextBatch(st, group);
  if (left.length && (group === "photos" || group === "music" || group === "files")) {
    // Fetch the next batch straight away; the tech only has to tap Save.
    act(st, group, $(`#rx-${group} button`));
  }
}
