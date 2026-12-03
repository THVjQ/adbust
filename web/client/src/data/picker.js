// The "Choose…" window: every photo, video, contact, chat, call, event, song,
// file or app on the old phone, with tick boxes. Photos and videos show as a
// grid of previews (loaded as they scroll into view), grouped by month, with
// album chips ("Camera", "Screenshots", "WhatsApp Images") to tick whole folders.

import { humanSize } from "./formats.js";
import { albums, describe, grouped, matches, sizeOf } from "./inventory.js";

const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) if (k != null) n.append(k);
  return n;
};
const PAGE = 240;                  // tiles/rows drawn per group before "Show more"

// Previews survive closing and reopening the window: key → object URL | null.
const thumbCache = new Map();
export function resetThumbs() {
  for (const u of thumbCache.values()) if (u) URL.revokeObjectURL(u);
  thumbCache.clear();
}
export const cachedThumb = (cat, key) => thumbCache.get(`${cat}|${key}`);

const fmtDur = (ms) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * o = {cat, title, ents, sel (Set, changed in place), grid (bool),
 *      thumbs: async (ents) => Map(key → {jpg|blob, dur}) | null,
 *      note, onClose()}
 */
export function openPicker(o) {
  let d = document.getElementById("picker");
  if (!d) {
    d = el("dialog", { id: "picker", className: "picker" });
    document.body.append(d);
  }
  const st = { filter: "all", q: "", open: new Set(), limit: new Map(), last: null };
  const groups0 = grouped(o.ents);
  // Small libraries open fully; big ones open the newest group only.
  if (o.ents.length <= 400 || groups0.length === 1) for (const g of groups0) st.open.add(g.key);
  else if (groups0[0]) st.open.add(groups0[0].key);

  const sum = el("span", { className: "pk-sum" });
  const search = el("input", { type: "search", placeholder: o.grid ? "Search by name or album" : "Search", className: "pk-search" });
  const allBtn = el("button", { className: "small" }, "Select all");
  const noneBtn = el("button", { className: "small" }, "Select none");
  const doneBtn = el("button", { className: "primary" }, "Done");
  const filters = el("div", { className: "pk-filters" });
  const chips = el("div", { className: "pk-chips" });
  const body = el("div", { className: "pk-body" });
  d.replaceChildren(
    el("div", { className: "pk-head" },
      el("div", { className: "pk-title" }, el("h2", {}, o.title), sum), doneBtn),
    el("div", { className: "pk-tools" }, search, filters, allBtn, noneBtn),
    o.note ? el("p", { className: "hint pk-note" }, o.note) : null,
    chips, body);

  const hasVideo = o.grid && o.ents.some((e) => e.video);
  const hasPhoto = o.grid && o.ents.some((e) => !e.video);
  if (hasVideo && hasPhoto) {
    for (const [k, t] of [["all", "All"], ["photo", "Photos"], ["video", "Videos"]]) {
      const b = el("button", { className: "small chipbtn" }, t);
      b.dataset.f = k;
      b.addEventListener("click", () => { st.filter = k; draw(); });
      filters.append(b);
    }
  }

  const visible = () => o.ents.filter((e) =>
    (st.filter === "all" || (st.filter === "video") === !!e.video) && matches(e, st.q));

  function summary() {
    const n = o.sel.size, size = sizeOf(o.ents, o.sel);
    sum.textContent = `${describe(o.cat, o.ents, o.sel)} chosen of ${o.ents.length.toLocaleString()}` +
      (size ? ` · ${humanSize(size)}` : "");
    for (const b of filters.children) b.classList.toggle("on", b.dataset.f === st.filter);
    const filtered = st.filter !== "all" || st.q;
    allBtn.textContent = filtered ? "Select all shown" : "Select all";
    noneBtn.textContent = filtered ? "Unselect shown" : "Select none";
    return n;
  }

  function setTri(box, ents) {
    const on = ents.filter((e) => o.sel.has(e.key)).length;
    box.checked = on > 0 && on === ents.length;
    box.indeterminate = on > 0 && on < ents.length;
  }

  function drawChips() {
    chips.replaceChildren();
    if (!o.grid) return;
    const list = albums(o.ents);
    if (list.length < 2) return;
    chips.append(el("span", { className: "hint" }, "Folders: "));
    for (const a of list) {
      const ents = o.ents.filter((e) => e.album === a.name);
      const box = el("input", { type: "checkbox" });
      setTri(box, ents);
      box.addEventListener("change", () => {
        const on = !ents.every((e) => o.sel.has(e.key));
        for (const e of ents) on ? o.sel.add(e.key) : o.sel.delete(e.key);
        draw();
      });
      chips.append(el("label", { className: "chip" }, box, ` ${a.name} `, el("span", { className: "muted" }, a.n.toLocaleString())));
    }
  }

  // ---------------------------------------------------------- previews
  const queue = [];
  let pumping = false;
  const io = o.thumbs ? new IntersectionObserver((xs) => {
    for (const x of xs) {
      if (!x.isIntersecting) continue;
      io.unobserve(x.target);
      const e = x.target._ent;
      if (e && !thumbCache.has(`${o.cat}|${e.key}`)) queue.push(x.target);
    }
    pump();
  }, { root: body, rootMargin: "300px" }) : null;

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.length && d.open) {
        // Newest requests first: what's on screen now.
        const batch = queue.splice(-24).filter((t) => t.isConnected);
        if (!batch.length) continue;
        let got = new Map();
        try { got = await o.thumbs(batch.map((t) => t._ent)) || new Map(); } catch { /* none */ }
        for (const t of batch) {
          const e = t._ent;
          const r = got.get(e.key);
          let url = null;
          if (r) url = URL.createObjectURL(r.blob || new Blob([r.jpg], { type: "image/jpeg" }));
          thumbCache.set(`${o.cat}|${e.key}`, url);
          if (r?.dur) e.dur = r.dur;
          paintTile(t, e);
        }
      }
    } finally {
      pumping = false;
    }
  }

  function paintTile(t, e) {
    const url = thumbCache.get(`${o.cat}|${e.key}`);
    const pic = t.querySelector(".pic");
    if (url) {
      pic.replaceChildren(el("img", { src: url, alt: "", loading: "lazy" }));
    } else if (url === null) {
      pic.replaceChildren(el("span", { className: "ext" }, (e.label.split(".").pop() || "").toUpperCase()));
    }
    const v = t.querySelector(".vid");
    if (v && e.dur) v.textContent = `▶ ${fmtDur(e.dur)}`;
  }

  // ---------------------------------------------------------- drawing
  function tile(e) {
    const t = el("button", { className: `tile${o.sel.has(e.key) ? " on" : ""}`, title: `${e.label} · ${humanSize(e.size)}` },
      el("span", { className: "pic" }, el("span", { className: "ext" }, "…")),
      e.video ? el("span", { className: "vid" }, "▶") : null,
      el("span", { className: "tick" }, "✓"));
    t.type = "button";
    t._ent = e;
    t.dataset.key = e.key;
    if (thumbCache.has(`${o.cat}|${e.key}`) || !io) {
      if (!io) thumbCache.set(`${o.cat}|${e.key}`, null);
      paintTile(t, e);
    } else {
      io.observe(t);
    }
    return t;
  }

  function row(e) {
    const box = el("input", { type: "checkbox", checked: o.sel.has(e.key) });
    const r = el("label", { className: "pk-row" }, box,
      el("span", { className: "pk-main" },
        el("span", { className: "pk-label" }, e.label, e.tag ? el("span", { className: "tag" }, e.tag) : null),
        e.sub || e.size ? el("span", { className: "hint" }, [e.sub, e.size && o.cat !== "apps" ? humanSize(e.size) : e.size ? humanSize(e.size) : ""].filter(Boolean).join(" · ")) : null,
        e.snippet ? el("span", { className: "pk-snip" }, e.snippet) : null));
    r.dataset.key = e.key;
    r._ent = e;
    return r;
  }

  let flat = [];                      // visible entries in drawn order, for shift-click
  function draw() {
    summary();
    drawChips();
    io?.disconnect();
    queue.length = 0;
    body.replaceChildren();
    flat = [];
    const vis = visible();
    if (!vis.length) {
      body.append(el("p", { className: "hint pk-empty" }, o.ents.length ? "Nothing matches." : "Nothing found on the phone."));
      return;
    }
    const gs = grouped(vis);
    const headers = gs.length > 1 || gs[0].key !== "";
    for (const g of gs) {
      const sec = el("section", { className: "pk-group" });
      const isOpen = !headers || st.open.has(g.key) || !!st.q;
      if (headers) {
        const box = el("input", { type: "checkbox" });
        setTri(box, g.ents);
        box.addEventListener("click", (ev) => ev.stopPropagation());
        box.addEventListener("change", () => {
          const on = !g.ents.every((e) => o.sel.has(e.key));
          for (const e of g.ents) on ? o.sel.add(e.key) : o.sel.delete(e.key);
          draw();
        });
        const chosen = g.ents.filter((e) => o.sel.has(e.key)).length;
        const size = g.ents.reduce((n, e) => n + (e.size || 0), 0);
        const head = el("div", { className: "pk-ghead" }, box,
          el("b", {}, g.label || "Other"),
          el("span", { className: "muted" }, ` ${chosen.toLocaleString()} of ${g.ents.length.toLocaleString()}${size ? ` · ${humanSize(size)}` : ""}`),
          el("span", { className: "pk-caret" }, isOpen ? "▾" : "▸"));
        head.addEventListener("click", () => {
          st.open.has(g.key) ? st.open.delete(g.key) : st.open.add(g.key);
          draw();
        });
        sec.append(head);
      }
      if (isOpen) {
        const lim = st.limit.get(g.key) || PAGE;
        const box = el("div", { className: o.grid ? "pk-grid" : "pk-list" });
        for (const e of g.ents.slice(0, lim)) {
          flat.push(e);
          box.append(o.grid ? tile(e) : row(e));
        }
        sec.append(box);
        if (g.ents.length > lim) {
          const more = el("button", { className: "small pk-more" }, `Show ${Math.min(PAGE * 4, g.ents.length - lim).toLocaleString()} more`);
          more.addEventListener("click", () => { st.limit.set(g.key, lim + PAGE * 4); draw(); });
          sec.append(more);
        }
      }
      body.append(sec);
    }
  }

  function toggle(e, shift) {
    const on = !o.sel.has(e.key);
    let span = [e];
    if (shift && st.last) {
      const a = flat.indexOf(st.last), b = flat.indexOf(e);
      if (a >= 0 && b >= 0) span = flat.slice(Math.min(a, b), Math.max(a, b) + 1);
    }
    for (const x of span) on ? o.sel.add(x.key) : o.sel.delete(x.key);
    st.last = e;
    for (const x of span) {
      const n = body.querySelector(`[data-key="${CSS.escape(x.key)}"]`);
      if (!n) continue;
      if (n.classList.contains("tile")) n.classList.toggle("on", on);
      else n.querySelector("input").checked = on;
    }
    // Group headers and the summary follow.
    for (const h of body.querySelectorAll(".pk-group")) {
      const ents = [...h.querySelectorAll("[data-key]")].map((n) => n._ent);
      const box = h.querySelector(".pk-ghead input");
      if (!box || !ents.length) continue;
      const g = grouped(visible()).find((x) => x.ents.includes(ents[0]));
      if (g) {
        setTri(box, g.ents);
        const chosen = g.ents.filter((x) => o.sel.has(x.key)).length;
        const size = g.ents.reduce((n, x) => n + (x.size || 0), 0);
        h.querySelector(".pk-ghead .muted").textContent =
          ` ${chosen.toLocaleString()} of ${g.ents.length.toLocaleString()}${size ? ` · ${humanSize(size)}` : ""}`;
      }
    }
    summary();
    drawChips();
  }

  body.addEventListener("click", (ev) => {
    const t = ev.target.closest(".tile");
    if (t) { toggle(t._ent, ev.shiftKey); return; }
    const r = ev.target.closest(".pk-row");
    if (r && ev.target.tagName === "INPUT") {
      // the checkbox already flipped itself; put it back and use toggle()
      ev.target.checked = !ev.target.checked;
      toggle(r._ent, ev.shiftKey);
    } else if (r) {
      ev.preventDefault();
      toggle(r._ent, ev.shiftKey);
    }
  });
  let timer;
  search.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => { st.q = search.value.trim(); draw(); }, 150);
  });
  allBtn.addEventListener("click", () => { for (const e of visible()) o.sel.add(e.key); draw(); });
  noneBtn.addEventListener("click", () => { for (const e of visible()) o.sel.delete(e.key); draw(); });
  const close = () => {
    io?.disconnect();
    queue.length = 0;
    if (d.open) d.close();
  };
  doneBtn.addEventListener("click", close);
  d.onclose = () => { io?.disconnect(); o.onClose?.(); };

  draw();
  if (!d.open) d.showModal();
  return { close, redraw: draw };
}

/** A strip of the first few previews, for the main page's photo row. */
export function strip(cat, ents, thumbs, n = 8) {
  const box = el("div", { className: "pk-strip" });
  const pick = ents.slice(0, n);
  for (const e of pick) {
    const s = el("span", { className: "pic" });
    s.dataset.key = e.key;
    box.append(s);
  }
  const paint = () => {
    for (const s of box.children) {
      const u = thumbCache.get(`${cat}|${s.dataset.key}`);
      if (u) s.replaceChildren(el("img", { src: u, alt: "" }));
    }
  };
  paint();
  const missing = pick.filter((e) => !thumbCache.has(`${cat}|${e.key}`));
  if (thumbs && missing.length) {
    thumbs(missing).then((got) => {
      for (const e of missing) {
        const r = got?.get(e.key);
        thumbCache.set(`${cat}|${e.key}`, r ? URL.createObjectURL(r.blob || new Blob([r.jpg], { type: "image/jpeg" })) : null);
        if (r?.dur) e.dur = r.dur;
      }
      paint();
    }).catch(() => {});
  }
  return box;
}
