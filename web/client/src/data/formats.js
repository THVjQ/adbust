// Converting phone data between the shapes phones use and files people can
// open. Pure functions only (no DOM, no device), so they run under node:test.
//
// The canonical shapes every source is turned into, and every target is fed
// from:
//   contact  {fn, n:{family,given,middle,prefix,suffix}, org, title,
//             tel:[{type,value}], email:[{type,value}],
//             adr:[{type,street,city,region,code,country}], url:[],
//             bday:"YYYY-MM-DD"|"--MM-DD", note, photo:{type,b64}|null}
//   message  {thread, address, name, date(ms), out, text, read, group,
//             members:[addr], attachments:[{name, file, mime}]}
//   call     {number, name, date(ms), duration(s), type}
//            type: in | out | missed | rejected | blocked | voicemail
//   event    {title, start(ms), end(ms), allDay, location, notes, rrule, uid}

// ------------------------------------------------------------ small bits

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** A file or folder name that's safe on Windows, macOS, Android and FAT32. */
export function safeName(s, fallback = "file") {
  let n = String(s ?? "").normalize("NFC")
    .replace(/[\u0000-\u001f<>:"/\\|?*\u007f]+/g, "_")
    .replace(/^[\s.]+|[\s.]+$/g, "")
    .slice(0, 120);
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = "_" + n;
  return n || fallback;
}

/** "IMG_1.jpg" taken → "IMG_1 (2).jpg", "IMG_1 (3).jpg", … */
export function uniqueName(name, taken) {
  if (!taken.has(name.toLowerCase())) {
    taken.add(name.toLowerCase());
    return name;
  }
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 2; ; i++) {
    const n = `${stem} (${i})${ext}`;
    if (!taken.has(n.toLowerCase())) {
      taken.add(n.toLowerCase());
      return n;
    }
  }
}

export const pad = (n, w = 2) => String(n).padStart(w, "0");

/** Local "2026-12-03 14:05" */
export function when(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
         `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function humanSize(n) {
  if (!(n > 0)) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i < 2 ? 0 : 1)} ${u[i]}`;
}

/** One CSV cell. A leading = + - @ is neutralised so Excel won't run it. */
function cell(v) {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
/** CSV with a UTF-8 BOM so Excel shows accents and emoji properly. */
export function csv(rows) {
  return "﻿" + rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

const MEDIA = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
  heic: "image/heic", heif: "image/heif", webp: "image/webp", bmp: "image/bmp",
  dng: "image/x-adobe-dng", tif: "image/tiff", tiff: "image/tiff",
  mp4: "video/mp4", m4v: "video/x-m4v", mov: "video/quicktime",
  "3gp": "video/3gpp", mkv: "video/x-matroska", webm: "video/webm",
  avi: "video/x-msvideo",
  mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav",
  flac: "audio/flac", ogg: "audio/ogg", opus: "audio/ogg", amr: "audio/amr",
  pdf: "application/pdf", txt: "text/plain", vcf: "text/vcard",
  ics: "text/calendar", html: "text/html", csv: "text/csv",
  doc: "application/msword", xls: "application/vnd.ms-excel",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip", apk: "application/vnd.android.package-archive",
};
export const ext = (name) => {
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(name || "");
  return m ? m[1].toLowerCase() : "";
};
export const mimeOf = (name) => MEDIA[ext(name)] || "application/octet-stream";
export const isImage = (name) => mimeOf(name).startsWith("image/");
export const isVideo = (name) => mimeOf(name).startsWith("video/");
export const isHeic = (name) => /^(heic|heif)$/.test(ext(name));

// ------------------------------------------------------------ vCard in

/** Bytes of quoted-printable text, decoded as UTF-8 (or Latin-1 if that fails). */
function unQP(s, charset) {
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const c = s.charCodeAt(i);
      if (c < 128) bytes.push(c);
      else bytes.push(...new TextEncoder().encode(s[i]));
    }
  }
  const u8 = new Uint8Array(bytes);
  try {
    return new TextDecoder(/8859|latin|1252/i.test(charset || "") ? "latin1" : "utf-8",
                           { fatal: true }).decode(u8);
  } catch {
    return new TextDecoder("latin1").decode(u8);
  }
}

const unescapeV = (s) => s.replace(/\\([\\;,nN:])/g, (_, c) =>
  c === "n" || c === "N" ? "\n" : c);

/** Split on unescaped `sep`. */
function splitV(s, sep) {
  const out = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && i + 1 < s.length) { cur += s[i] + s[i + 1]; i++; continue; }
    if (s[i] === sep) { out.push(cur); cur = ""; continue; }
    cur += s[i];
  }
  out.push(cur);
  return out;
}

function typeOf(params, fallback) {
  const t = [];
  for (const [k, v] of params) {
    if (k === "TYPE") t.push(...v.split(","));
    else if (!v && /^(HOME|WORK|CELL|MOBILE|FAX|PAGER|MAIN|OTHER|VOICE|PREF|INTERNET|IPHONE)$/.test(k)) t.push(k);
  }
  const low = t.map((x) => x.toLowerCase().replace(/"/g, ""))
    .filter((x) => !["pref", "voice", "internet"].includes(x));
  if (low.includes("cell") || low.includes("mobile") || low.includes("iphone")) return "mobile";
  if (low.includes("fax")) return low.includes("home") ? "homefax" : "workfax";
  if (low.includes("home")) return "home";
  if (low.includes("work")) return "work";
  if (low.includes("main")) return "main";
  if (low.includes("pager")) return "pager";
  return fallback;
}

/** Every contact in a .vcf (vCard 2.1, 3.0 or 4.0). */
export function parseVcf(text) {
  // Unfold: RFC folding (CRLF + space/tab), and QP soft line breaks.
  const raw = String(text).replace(/\r\n?/g, "\n").split("\n");
  const lines = [];
  for (const l of raw) {
    const prev = lines.length - 1;
    if ((l.startsWith(" ") || l.startsWith("\t")) && prev >= 0) {
      lines[prev] += l.slice(1);
    } else if (prev >= 0 && /ENCODING=QUOTED-PRINTABLE/i.test(lines[prev].split(":")[0]) &&
               lines[prev].endsWith("=")) {
      lines[prev] = lines[prev].slice(0, -1) + l;
    } else {
      lines.push(l);
    }
  }
  const out = [];
  let c = null;
  for (const line of lines) {
    const colon = (() => {
      // first ":" not inside a quoted parameter value
      let q = false;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '"') q = !q;
        else if (line[i] === ":" && !q) return i;
      }
      return -1;
    })();
    if (colon < 0) continue;
    const head = line.slice(0, colon);
    let value = line.slice(colon + 1);
    const parts = head.split(";");
    const name = parts[0].replace(/^[^.]*\./, "").toUpperCase();   // drop "item1."
    const params = parts.slice(1).map((p) => {
      const eq = p.indexOf("=");
      return eq < 0 ? [p.toUpperCase(), ""] : [p.slice(0, eq).toUpperCase(), p.slice(eq + 1)];
    });
    const param = (k) => params.find(([pk]) => pk === k)?.[1] || "";
    if (name === "BEGIN" && /^vcard$/i.test(value.trim())) {
      c = { fn: "", n: {}, org: "", title: "", tel: [], email: [], adr: [], url: [],
            bday: "", note: "", photo: null };
      continue;
    }
    if (!c) continue;
    if (name === "END" && /^vcard$/i.test(value.trim())) {
      if (!c.fn) c.fn = displayName(c);
      if (c.fn || c.tel.length || c.email.length) out.push(c);
      c = null;
      continue;
    }
    const enc = param("ENCODING").toUpperCase();
    const isQP = enc === "QUOTED-PRINTABLE";
    const isB64 = enc === "B" || enc === "BASE64" ||
                  params.some(([k]) => k === "BASE64");
    const dec = (s) => (isQP ? unQP(s, param("CHARSET")) : s);
    switch (name) {
      case "FN": c.fn = unescapeV(dec(value)).trim(); break;
      case "N": {
        const [family, given, middle, prefix, suffix] =
          splitV(dec(value), ";").map((x) => unescapeV(x).trim());
        c.n = { family: family || "", given: given || "", middle: middle || "",
                prefix: prefix || "", suffix: suffix || "" };
        break;
      }
      case "ORG": c.org = splitV(dec(value), ";").map(unescapeV).filter(Boolean).join(", "); break;
      case "TITLE": c.title = unescapeV(dec(value)); break;
      case "TEL": {
        const v = unescapeV(dec(value)).replace(/^tel:/i, "").trim();
        if (v) c.tel.push({ type: typeOf(params, "other"), value: v });
        break;
      }
      case "EMAIL": {
        const v = unescapeV(dec(value)).trim();
        if (v) c.email.push({ type: typeOf(params, "other"), value: v });
        break;
      }
      case "ADR": {
        const f = splitV(dec(value), ";").map((x) => unescapeV(x).trim());
        const street = [f[0], f[1], f[2]].filter(Boolean).join("\n");
        const a = { type: typeOf(params, "home"), street, city: f[3] || "",
                    region: f[4] || "", code: f[5] || "", country: f[6] || "" };
        if (street || a.city || a.region || a.code || a.country) c.adr.push(a);
        break;
      }
      case "URL": { const v = unescapeV(dec(value)).trim(); if (v) c.url.push(v); break; }
      case "BDAY": {
        const v = value.trim();
        const m = /^(\d{4}|--)-?(\d{2})-?(\d{2})/.exec(v);
        if (m) c.bday = m[1] === "--" ? `--${m[2]}-${m[3]}` : `${m[1]}-${m[2]}-${m[3]}`;
        break;
      }
      case "NOTE": c.note = unescapeV(dec(value)); break;
      case "PHOTO": {
        let v = value.trim();
        const dm = /^data:image\/(\w+);base64,(.*)$/i.exec(v);
        if (dm) c.photo = { type: dm[1].toUpperCase(), b64: dm[2] };
        else if (isB64 && v) {
          c.photo = { type: (param("TYPE") || "JPEG").toUpperCase(), b64: v.replace(/\s+/g, "") };
        }
        break;
      }
      default: break;
    }
  }
  return out;
}

export function displayName(c) {
  const n = c.n || {};
  const name = [n.prefix, n.given, n.middle, n.family, n.suffix]
    .filter(Boolean).join(" ").trim();
  return name || c.org || c.tel?.[0]?.value || c.email?.[0]?.value || "";
}

// ------------------------------------------------------------ vCard out

const escV = (s) => String(s ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;")
  .replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

/** Fold to 75 octets (counting UTF-8 bytes; never splitting a character). */
export function fold(line) {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const out = [];
  let cur = "", bytes = 0, limit = 75;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    if (bytes + b > limit) {
      out.push(cur);
      cur = "";
      bytes = 0;
      limit = 74;               // continuation lines start with a space
    }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join("\r\n ");
}

const VTYPE = { mobile: "CELL", home: "HOME", work: "WORK", main: "MAIN",
                homefax: "HOME,FAX", workfax: "WORK,FAX", pager: "PAGER",
                other: "OTHER" };

/** vCard 3.0, which iPhone, Android, Outlook and Google Contacts all read. */
export function buildVcf(contacts) {
  const out = [];
  for (const c of contacts) {
    const n = c.n || {};
    const L = ["BEGIN:VCARD", "VERSION:3.0"];
    L.push(`N:${[n.family, n.given, n.middle, n.prefix, n.suffix].map(escV).join(";")}`);
    L.push(`FN:${escV(c.fn || displayName(c) || "No name")}`);
    if (c.org) L.push(`ORG:${escV(c.org)}`);
    if (c.title) L.push(`TITLE:${escV(c.title)}`);
    for (const t of c.tel || []) L.push(`TEL;TYPE=${VTYPE[t.type] || "OTHER"}:${escV(t.value)}`);
    for (const e of c.email || [])
      L.push(`EMAIL;TYPE=INTERNET,${VTYPE[e.type] === "CELL" ? "OTHER" : (VTYPE[e.type] || "OTHER")}:${escV(e.value)}`);
    for (const a of c.adr || []) {
      L.push(`ADR;TYPE=${a.type === "work" ? "WORK" : a.type === "other" ? "OTHER" : "HOME"}:` +
             ["", "", a.street, a.city, a.region, a.code, a.country].map(escV).join(";"));
    }
    for (const u of c.url || []) L.push(`URL:${escV(u)}`);
    if (c.bday) L.push(`BDAY:${c.bday}`);
    if (c.note) L.push(`NOTE:${escV(c.note)}`);
    if (c.photo?.b64) L.push(`PHOTO;ENCODING=b;TYPE=${c.photo.type || "JPEG"}:${c.photo.b64}`);
    L.push("END:VCARD");
    out.push(L.map(fold).join("\r\n"));
  }
  return out.join("\r\n") + (out.length ? "\r\n" : "");
}

export function contactsCsv(contacts) {
  const maxT = Math.max(1, ...contacts.map((c) => c.tel.length));
  const maxE = Math.max(1, ...contacts.map((c) => c.email.length));
  const head = ["Name", "First name", "Last name", "Organisation", "Job title"];
  for (let i = 1; i <= maxT; i++) head.push(`Phone ${i}`, `Phone ${i} type`);
  for (let i = 1; i <= maxE; i++) head.push(`Email ${i}`);
  head.push("Address", "Birthday", "Website", "Notes");
  const rows = [head];
  for (const c of contacts) {
    const r = [c.fn || displayName(c), c.n?.given || "", c.n?.family || "", c.org, c.title];
    for (let i = 0; i < maxT; i++) r.push(c.tel[i]?.value || "", c.tel[i]?.type || "");
    for (let i = 0; i < maxE; i++) r.push(c.email[i]?.value || "");
    r.push(c.adr.map((a) => [a.street, a.city, a.region, a.code, a.country]
      .filter(Boolean).join(", ")).join(" | "), c.bday, c.url.join(" "), c.note);
    rows.push(r);
  }
  return csv(rows);
}

// ------------------------------------------------------------ messages

/** Group messages into conversations, newest conversation first. */
export function threads(messages) {
  const m = new Map();
  for (const msg of messages) {
    const key = msg.thread || msg.address || "unknown";
    if (!m.has(key)) m.set(key, { key, address: msg.address, name: msg.name || "",
                                  group: !!msg.group, members: msg.members || [],
                                  messages: [] });
    const t = m.get(key);
    if (!t.name && msg.name) t.name = msg.name;
    t.messages.push(msg);
  }
  const list = [...m.values()];
  for (const t of list) t.messages.sort((a, b) => a.date - b.date);
  list.sort((a, b) => (b.messages.at(-1)?.date || 0) - (a.messages.at(-1)?.date || 0));
  return list;
}

export const threadTitle = (t) => t.name || (t.group ? t.members.join(", ") : t.address) || "Unknown";

/** Apply a phone-number → name lookup (from the contacts) to messages/calls. */
export function nameLookup(contacts) {
  const m = new Map();
  const key = (s) => String(s || "").replace(/[^\d]/g, "").slice(-9);
  for (const c of contacts || []) {
    for (const t of c.tel || []) {
      const k = key(t.value);
      if (k.length >= 6 && !m.has(k)) m.set(k, c.fn || displayName(c));
    }
    for (const e of c.email || []) m.set(e.value.toLowerCase(), c.fn || displayName(c));
  }
  return (addr) => m.get(key(addr)) || m.get(String(addr || "").toLowerCase()) || "";
}

const PAGE_CSS = `body{font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:#f2f4f7;color:#101828}
header{background:#24435c;color:#fff;padding:14px 18px}header h1{margin:0;font-size:19px}header p{margin:4px 0 0;opacity:.8;font-size:13px}
main{max-width:760px;margin:0 auto;padding:14px}a{color:#175cd3}
.list a{display:flex;justify-content:space-between;gap:12px;background:#fff;border-radius:10px;padding:10px 14px;margin:6px 0;text-decoration:none;color:inherit}
.list small{color:#667085;white-space:nowrap}.day{text-align:center;color:#667085;font-size:12px;margin:16px 0 6px}
.b{max-width:78%;padding:8px 12px;border-radius:16px;margin:3px 0;white-space:pre-wrap;word-wrap:break-word}
.in{background:#fff;margin-right:auto;border-bottom-left-radius:4px}.out{background:#1570ef;color:#fff;margin-left:auto;border-bottom-right-radius:4px}
.row{display:flex;flex-direction:column}.t{font-size:11px;opacity:.7;margin-top:2px}.who{font-size:12px;font-weight:600;opacity:.8}
.b img,.b video{max-width:100%;border-radius:10px;display:block;margin-top:4px}
table{border-collapse:collapse;width:100%;background:#fff;border-radius:10px;overflow:hidden}td,th{padding:7px 10px;border-bottom:1px solid #eaecf0;text-align:left}
th{font-size:12px;text-transform:uppercase;color:#475467}@media print{body{background:#fff}}`;

const page = (title, sub, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>${PAGE_CSS}</style></head><body><header><h1>${esc(title)}</h1>${sub ? `<p>${esc(sub)}</p>` : ""}</header>
<main>${body}</main></body></html>`;

/**
 * Readable messages: an index page plus one page per conversation.
 * Returns [{name, text}] (names relative to the Messages folder).
 */
export function messagesHtml(messages, { phone = "" } = {}) {
  const ts = threads(messages);
  const files = [];
  const taken = new Set(["index.html"]);
  const links = [];
  for (const t of ts) {
    const title = threadTitle(t);
    const fname = uniqueName(safeName(title, "conversation").slice(0, 60) + ".html", taken);
    let lastDay = "";
    const body = t.messages.map((m) => {
      const d = new Date(m.date);
      const day = d.toLocaleDateString("en-AU", { weekday: "short", day: "numeric",
                                                  month: "long", year: "numeric" });
      const sep = day !== lastDay ? `<div class="day">${esc(day)}</div>` : "";
      lastDay = day;
      const att = (m.attachments || []).map((a) => {
        const src = "attachments/" + a.file.split("/").map(encodeURIComponent).join("/");
        if (/^image\//.test(a.mime || mimeOf(a.file))) return `<a href="${src}"><img src="${src}" alt="${esc(a.name)}" loading="lazy"></a>`;
        if (/^video\//.test(a.mime || mimeOf(a.file))) return `<video src="${src}" controls preload="none"></video>`;
        return `<div><a href="${src}">📎 ${esc(a.name || a.file)}</a></div>`;
      }).join("");
      const who = t.group && !m.out ? `<div class="who">${esc(m.name || m.address)}</div>` : "";
      return `${sep}<div class="row"><div class="b ${m.out ? "out" : "in"}">${who}${esc(m.text)}${att}` +
             `<div class="t">${esc(d.toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" }))}</div></div></div>`;
    }).join("\n");
    files.push({ name: fname, text: page(title, `${t.messages.length} messages` +
      (t.group ? ` · group: ${t.members.join(", ")}` : t.name ? ` · ${t.address}` : ""),
      `<p><a href="index.html">← All conversations</a></p>${body}`) });
    const last = t.messages.at(-1);
    links.push(`<a href="${encodeURIComponent(fname)}"><span><b>${esc(title)}</b><br>` +
      `<small>${esc((last?.text || (last?.attachments?.length ? "📎 attachment" : "")).slice(0, 80))}</small></span>` +
      `<small>${esc(when(last?.date))}<br>${t.messages.length} msgs</small></a>`);
  }
  files.unshift({ name: "index.html", text: page("Messages",
    `${messages.length} messages in ${ts.length} conversations${phone ? ` · from ${phone}` : ""}`,
    `<div class="list">${links.join("\n")}</div>`) });
  return files;
}

export function messagesCsv(messages) {
  const rows = [["Date", "Conversation", "Direction", "From / to", "Name", "Text", "Attachments"]];
  for (const m of [...messages].sort((a, b) => a.date - b.date)) {
    rows.push([when(m.date), m.group ? (m.members || []).join(", ") : m.address,
               m.out ? "Sent" : "Received", m.address, m.name, m.text,
               (m.attachments || []).map((a) => a.file).join(" ")]);
  }
  return csv(rows);
}

// "SMS Backup & Restore" (SyncTech) XML: the free Play Store app that can put
// these back into an Android phone's own Messages. Only it can write them:
// Android lets just the default SMS app add messages.
const xa = (s) => String(s ?? "")
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/\n/g, "&#10;").replace(/\r/g, "&#13;").replace(/\t/g, "&#9;");

const readable = (ms) => new Date(ms).toLocaleString("en-AU", {
  day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit",
  second: "2-digit" });

/** SMS only (1-to-1 conversations); group chats need MMS and stay in the readable copy. */
export function smsBackupXml(messages) {
  const list = messages.filter((m) => !m.group && m.address && (m.text || "").length)
    .sort((a, b) => a.date - b.date);
  const body = list.map((m) =>
    `  <sms protocol="0" address="${xa(m.address)}" date="${Math.round(m.date)}" ` +
    `type="${m.out ? 2 : 1}" subject="null" body="${xa(m.text)}" toa="null" sc_toa="null" ` +
    `service_center="null" read="${m.read === false ? 0 : 1}" status="-1" locked="0" ` +
    `date_sent="0" sub_id="-1" readable_date="${xa(readable(m.date))}" ` +
    `contact_name="${xa(m.name || "(Unknown)")}" />`).join("\n");
  return { count: list.length,
           text: `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>\n` +
                 `<smses count="${list.length}">\n${body}${list.length ? "\n" : ""}</smses>\n` };
}

// ------------------------------------------------------------ calls

const CALL_SBR = { in: 1, out: 2, missed: 3, voicemail: 4, rejected: 5, blocked: 6 };
const CALL_WORD = { in: "Incoming", out: "Outgoing", missed: "Missed", voicemail: "Voicemail",
                    rejected: "Declined", blocked: "Blocked" };

export function callsXml(calls) {
  const list = [...calls].sort((a, b) => a.date - b.date);
  const body = list.map((c) =>
    `  <call number="${xa(c.number)}" duration="${Math.round(c.duration || 0)}" ` +
    `date="${Math.round(c.date)}" type="${CALL_SBR[c.type] || 1}" presentation="1" ` +
    `subscription_id="-1" readable_date="${xa(readable(c.date))}" ` +
    `contact_name="${xa(c.name || "(Unknown)")}" />`).join("\n");
  return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>\n` +
         `<calls count="${list.length}">\n${body}${list.length ? "\n" : ""}</calls>\n`;
}

const dur = (s) => {
  s = Math.round(s || 0);
  return s >= 3600 ? `${Math.floor(s / 3600)}h ${pad(Math.floor(s / 60) % 60)}m`
    : `${Math.floor(s / 60)}:${pad(s % 60)}`;
};

export function callsCsv(calls) {
  const rows = [["Date", "Type", "Number", "Name", "Duration (seconds)"]];
  for (const c of [...calls].sort((a, b) => b.date - a.date))
    rows.push([when(c.date), CALL_WORD[c.type] || c.type, c.number, c.name, Math.round(c.duration || 0)]);
  return csv(rows);
}

export function callsHtml(calls, { phone = "" } = {}) {
  const rows = [...calls].sort((a, b) => b.date - a.date).map((c) =>
    `<tr><td>${esc(when(c.date))}</td><td>${esc(CALL_WORD[c.type] || c.type)}</td>` +
    `<td>${esc(c.name || "")}${c.name ? "<br>" : ""}<small>${esc(c.number)}</small></td>` +
    `<td>${esc(dur(c.duration))}</td></tr>`).join("\n");
  return page("Call history", `${calls.length} calls${phone ? ` · from ${phone}` : ""}`,
    `<table><tr><th>When</th><th>Type</th><th>Who</th><th>Length</th></tr>${rows}</table>`);
}

// ------------------------------------------------------------ calendar

const escI = (s) => String(s ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;")
  .replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const utc = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const dateOnly = (ms) => {
  // All-day events are stored at UTC midnight on Android and iPhone alike.
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
};

export function buildIcs(events, { name = "Calendar" } = {}) {
  const L = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//adbust//data transfer//EN",
             "CALSCALE:GREGORIAN", `X-WR-CALNAME:${escI(name)}`];
  const stamp = utc(Date.now());
  events.forEach((e, i) => {
    if (!e.start) return;
    L.push("BEGIN:VEVENT", `UID:${escI(e.uid || `adbust-${e.start}-${i}@adb.thvjq.com.au`)}`,
           `DTSTAMP:${stamp}`);
    if (e.allDay) {
      const end = e.end && e.end > e.start ? e.end : e.start + 86400000;
      L.push(`DTSTART;VALUE=DATE:${dateOnly(e.start)}`, `DTEND;VALUE=DATE:${dateOnly(end)}`);
    } else {
      L.push(`DTSTART:${utc(e.start)}`, `DTEND:${utc(e.end && e.end > e.start ? e.end : e.start + 3600000)}`);
    }
    L.push(`SUMMARY:${escI(e.title || "(no title)")}`);
    if (e.location) L.push(`LOCATION:${escI(e.location)}`);
    if (e.notes) L.push(`DESCRIPTION:${escI(e.notes)}`);
    if (e.rrule && /^FREQ=[A-Z]+(;[A-Z]+=[A-Za-z0-9,+-:]+)*$/.test(e.rrule)) L.push(`RRULE:${e.rrule}`);
    L.push("END:VEVENT");
  });
  L.push("END:VCALENDAR");
  return L.map(fold).join("\r\n") + "\r\n";
}

// ------------------------------------------------------------ apps, README

export function appsHtml(apps, { phone = "", platform = "android" } = {}) {
  const rows = [...apps].sort((a, b) => (a.label || a.id).localeCompare(b.label || b.id))
    .map((a) => {
      const link = platform === "ios"
        ? `https://apps.apple.com/search?term=${encodeURIComponent(a.label || a.id)}`
        : `https://play.google.com/store/apps/details?id=${encodeURIComponent(a.id)}`;
      return `<tr><td><b>${esc(a.label || a.id)}</b><br><small>${esc(a.id)}</small></td>` +
             `<td>${esc(a.version || "")}</td><td><a href="${esc(link)}">${platform === "ios" ? "App Store" : "Play Store"}</a></td></tr>`;
    }).join("\n");
  return page("Apps", `${apps.length} apps${phone ? ` on ${phone}` : ""} — install them again on the new phone`,
    `<p>App data (logins, game progress, chats) isn't part of this copy. Most apps get it back
when you sign in; WhatsApp, Signal and authenticator apps have their own transfer — see the checklist.</p>
<table><tr><th>App</th><th>Version</th><th></th></tr>${rows}</table>`);
}

export const FOLDERS = {
  photos: "Photos & videos", music: "Music", files: "Files", contacts: "Contacts",
  messages: "Messages", calls: "Call history", calendar: "Calendar", apps: "Apps",
  whatsapp: "WhatsApp",
};

export function readmeHtml({ phone, date = new Date(), sections }) {
  const how = {
    photos: "Ordinary JPG/PNG photos and MP4/MOV videos, in the phone's own folders. iPhone HEIC photos were turned into JPG so any computer can open them.",
    music: "Audio files as they were on the phone.",
    files: "Downloads, documents and voice recordings, in the phone's own folders.",
    contacts: "<b>contacts.vcf</b> imports into any phone, Outlook, Gmail or iCloud. <b>contacts.csv</b> opens in Excel.",
    messages: "Open <b>index.html</b> to read every conversation in a web browser. <b>messages.csv</b> opens in Excel. The <b>.xml</b> file puts the texts back into an Android phone with the free \"SMS Backup &amp; Restore\" app.",
    calls: "<b>calls.html</b> to read, <b>calls.csv</b> for Excel, and the <b>.xml</b> file for the \"SMS Backup &amp; Restore\" app on Android.",
    calendar: "<b>calendar.ics</b> imports into Google Calendar, Outlook or an iPhone.",
    apps: "<b>apps.html</b> lists every app, with a link to install it again.",
    whatsapp: "WhatsApp photos, videos, voice messages and documents open normally. <b>Databases</b> is WhatsApp's chat backup: it's encrypted and only WhatsApp can read it, by copying the WhatsApp folder back onto a phone (Android/media/com.whatsapp/) before WhatsApp is set up, then tapping Restore.",
  };
  const rows = sections.map((s) =>
    `<tr><td><b>${esc(FOLDERS[s.cat] || s.cat)}</b><br><small>${esc(s.summary || "")}</small></td><td>${how[s.cat] || ""}</td></tr>`).join("\n");
  return page("Phone copy", `${phone || "Phone"} · copied ${date.toLocaleString("en-AU", { dateStyle: "long", timeStyle: "short" })}`,
    `<p>Everything here is in normal file formats, so it opens without any special software.</p>
<table><tr><th>Folder</th><th>What's inside</th></tr>${rows}</table>
<p><small>Made with adbust data transfer. Nothing was uploaded anywhere: the copy went straight from the phone to this drive.</small></p>`);
}

/** All conversations in ONE page (for phones, which can't open a folder of pages). */
export function messagesOneFile(messages, { phone = "" } = {}) {
  const ts = threads(messages);
  const parts = ts.map((t) => {
    const rows = t.messages.map((m) => {
      const who = t.group && !m.out ? `<div class="who">${esc(m.name || m.address)}</div>` : "";
      const att = m.attachments?.length ? `<div>📎 ${m.attachments.length} attachment(s)</div>` : "";
      return `<div class="row"><div class="b ${m.out ? "out" : "in"}">${who}${esc(m.text)}${att}` +
             `<div class="t">${esc(when(m.date))}</div></div></div>`;
    }).join("\n");
    return `<details><summary class="list"><b>${esc(threadTitle(t))}</b> · ${t.messages.length} messages · ` +
           `${esc(when(t.messages.at(-1)?.date))}</summary>${rows}</details>`;
  }).join("\n");
  return page("Messages", `${messages.length} messages in ${ts.length} conversations${phone ? ` · from ${phone}` : ""}`,
    `<style>summary{background:#fff;border-radius:10px;padding:10px 14px;margin:6px 0;cursor:pointer}</style>${parts}`);
}
