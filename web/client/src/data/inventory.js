// What's on the old phone, as pickable entries. Pure (no DOM), so it's tested.
//
// Every category becomes a list of entries:
//   {key, label, sub, group, groupLabel, size, date, video, album, tag, item}
// and the page keeps a Set of chosen keys per category.

import { displayName, threads, threadTitle } from "./formats.js";

export const VIDEO = /\.(mp4|mov|m4v|3gp|mkv|webm|avi)$/i;
const MONTH = new Intl.DateTimeFormat("en-AU", { month: "long", year: "numeric" });
const DAY = new Intl.DateTimeFormat("en-AU", { day: "numeric", month: "short", year: "numeric" });

const monthKey = (ms) => {
  if (!ms) return ["0000-00", "No date"];
  const d = new Date(ms);
  return [`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`, MONTH.format(d)];
};
export const day = (ms) => (ms ? DAY.format(new Date(ms)) : "");

/** The folder a photo sits in, as people know it ("Camera", "Screenshots"). */
export function albumOf(rel) {
  const parts = String(rel).split("/");
  parts.pop();
  const dir = parts.at(-1) || "";
  if (/^\d{3}APPLE$|^\d{3}_\d{4}$|^\d{3}CLOUD$/i.test(dir)) return "Camera roll";
  if (parts.length === 1 && /^dcim$/i.test(dir)) return "Camera";
  return dir || "Other";
}

const folderOf = (rel) => {
  const i = String(rel).lastIndexOf("/");
  return i > 0 ? rel.slice(0, i) : "";
};

const durText = (s) => {
  s = Math.round(s || 0);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
};
const CALL = { in: "Incoming", out: "Outgoing", missed: "Missed", rejected: "Declined",
               blocked: "Blocked", voicemail: "Voicemail" };

// WhatsApp's media folders, by what people call them.
const WA_PARTS = {
  Images: "Photos", Video: "Videos", "Voice Notes": "Voice messages", Audio: "Audio",
  Documents: "Documents", Stickers: "Stickers", "Animated Gifs": "GIFs",
  "Video Notes": "Video messages", "Profile Photos": "Profile photos",
};
/** Which part of WhatsApp a file (path inside its folder) belongs to. */
export function waPart(inner) {
  const [top, sub] = inner.split("/");
  if (top === "Databases") return "Chat backup";
  if (top === "Backups") return "Settings & stickers backup";
  if (top === "Media" && sub && inner.split("/").length > 2) {
    const k = sub.replace(/^WhatsApp (Business )?/, "");
    return WA_PARTS[k] || k;
  }
  return "Other";
}
const WA_ORDER = ["Chat backup", "Photos", "Videos", "Voice messages", "Documents", "Audio",
                  "Video messages", "GIFs", "Stickers", "Profile photos", "Settings & stickers backup"];

/** Newest chat backup time (ms) in a WhatsApp variant, or 0. */
export function waBackupTime(files) {
  return Math.max(0, ...files.filter((f) => /^Databases\/msgstore/.test(f.inner)).map((f) => (f.mtime || 0) * 1000));
}

/** Raw source data for one category → entries, newest first where it matters. */
export function entries(cat, raw) {
  raw = raw || [];
  switch (cat) {
    case "photos":
    case "music":
    case "files": {
      const out = raw.map((f) => {
        const date = (f.mtime || 0) * 1000;
        const [mk, ml] = monthKey(date);
        const photos = cat === "photos";
        const dir = folderOf(f.rel);
        return { key: f.rel, label: f.name, size: f.size || 0, date,
                 group: photos ? mk : dir, groupLabel: photos ? ml : dir.replace(/\//g, " › ") || "Main folder",
                 album: photos ? albumOf(f.rel) : "", video: VIDEO.test(f.name), item: f };
      });
      return cat === "photos" ? out.sort((a, b) => b.date - a.date)
        : out.sort((a, b) => a.group.localeCompare(b.group) || a.label.localeCompare(b.label));
    }
    case "whatsapp": {
      const out = [];
      for (const v of raw) {
        const parts = new Map();
        for (const f of v.files) {
          const part = waPart(f.inner);
          if (!parts.has(part)) parts.set(part, []);
          parts.get(part).push(f);
        }
        const backup = waBackupTime(v.files);
        for (const [part, files] of parts) {
          const size = files.reduce((k, f) => k + f.size, 0);
          const n = files.length;
          out.push({
            key: `${v.pkg}|${part}`, label: part, group: v.pkg, groupLabel: v.name, size,
            sub: part === "Chat backup" ? (backup ? `backup from ${day(backup)} ${new Date(backup).toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" })}` : "")
              : `${n.toLocaleString()} file${n === 1 ? "" : "s"}`,
            tag: part === "Chat backup" ? "Needed for the chats" : "",
            order: WA_ORDER.indexOf(part) < 0 ? 99 : WA_ORDER.indexOf(part),
            item: { pkg: v.pkg, name: v.name, dir: v.dir, part, files, backup },
          });
        }
      }
      return out.sort((a, b) => a.group.localeCompare(b.group) || a.order - b.order || a.label.localeCompare(b.label));
    }
    case "contacts":
      return raw.map((c, i) => {
        const label = (c.fn || displayName(c) || "").trim();
        const first = (label[0] || "#").toUpperCase();
        const L = /[A-Z]/.test(first) ? first : "#";
        return { key: `c${i}`, label: label || "(no name)", group: L, groupLabel: L,
                 sub: [c.tel?.[0]?.value, c.email?.[0]?.value, c.org].filter(Boolean).join(" · "),
                 tag: c.synced ? `In ${c.synced}` : "", size: 0, item: c };
      }).sort((a, b) => (a.group === "#") - (b.group === "#") || a.label.localeCompare(b.label));
    case "messages":
      return threads(raw).map((t) => {
        const last = t.messages.at(-1) || {};
        const n = t.messages.length;
        const att = t.messages.reduce((k, m) => k + (m.attachments?.length || 0), 0);
        return { key: t.key, label: threadTitle(t), group: "", groupLabel: "",
                 sub: `${n.toLocaleString()} message${n === 1 ? "" : "s"}` +
                      (att ? ` · ${att} photo${att === 1 ? "" : "s"}/files` : "") +
                      (last.date ? ` · last ${day(last.date)}` : ""),
                 snippet: String(last.text || "").slice(0, 120), date: last.date || 0,
                 tag: t.group ? "Group" : "", count: n, size: 0, item: t };
      });
    case "calls":
      return raw.map((c, i) => {
        const [mk, ml] = monthKey(c.date);
        return { key: `k${i}`, label: c.name || c.number || "Unknown number", group: mk, groupLabel: ml,
                 sub: [CALL[c.type] || c.type, day(c.date), c.duration ? durText(c.duration) : "",
                       c.name ? c.number : ""].filter(Boolean).join(" · "),
                 date: c.date, size: 0, item: c };
      }).sort((a, b) => b.date - a.date);
    case "calendar":
      return raw.map((e, i) => {
        const y = e.start ? String(new Date(e.start).getFullYear()) : "No date";
        return { key: `e${i}`, label: e.title || "(no title)", group: y, groupLabel: y,
                 sub: [day(e.start), e.allDay ? "all day" : "", e.rrule ? "repeats" : "", e.location]
                   .filter(Boolean).join(" · "),
                 date: e.start || 0, size: 0, item: e };
      }).sort((a, b) => b.date - a.date);
    case "apps":
      return raw.map((a) => ({
        key: a.id, label: a.label || a.id, group: "", groupLabel: "", size: a.size || 0,
        sub: [a.version ? `version ${a.version}` : "",
              a.installer === undefined ? "" : a.installer === "com.android.vending" ? "Play Store"
                : a.installer ? `from ${a.installer}` : "installed by hand"].filter(Boolean).join(" · "),
        tag: a.installer === "com.android.vending" ? "Play Store" : "", item: a,
      })).sort((a, b) => a.label.localeCompare(b.label));
    default:
      return [];
  }
}

/**
 * What a tick on the category means: everything, except where some of it
 * is better left (Google-account contacts and Play Store apps when going to
 * another Android phone: they come back by signing in / the Play Store).
 */
export function recommended(cat, ents, src, dst) {
  const a2a = src === "android" && dst === "android";
  return new Set(ents.filter((e) => {
    if (a2a && cat === "contacts") return !e.item.synced;
    if (a2a && cat === "apps") return e.item.installer !== "com.android.vending";
    return true;
  }).map((e) => e.key));
}

/** The chosen source items for a category (messages: every message of the chosen chats). */
export function chosen(cat, ents, sel) {
  const on = ents.filter((e) => sel.has(e.key));
  if (cat === "messages") return on.flatMap((e) => e.item.messages);
  return on.map((e) => e.item);
}

export function sizeOf(ents, sel) {
  let n = 0;
  for (const e of ents) if (sel.has(e.key)) n += e.size || 0;
  return n;
}

/** Entries in groups, in order: [{key, label, ents}] */
export function grouped(ents) {
  const m = new Map();
  for (const e of ents) {
    if (!m.has(e.group)) m.set(e.group, { key: e.group, label: e.groupLabel, ents: [] });
    m.get(e.group).ents.push(e);
  }
  return [...m.values()];
}

/** Albums with counts, biggest first: [{name, n}] */
export function albums(ents) {
  const m = new Map();
  for (const e of ents) m.set(e.album, (m.get(e.album) || 0) + 1);
  return [...m].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
}

/** Search across label/sub/snippet. */
export function matches(e, q) {
  if (!q) return true;
  q = q.toLowerCase();
  return `${e.label} ${e.sub || ""} ${e.snippet || ""} ${e.album || ""}`.toLowerCase().includes(q);
}

/** "312 photos and 40 videos", "12 chats", for the summary line. */
export function describe(cat, ents, sel) {
  const on = ents.filter((e) => sel.has(e.key));
  const n = on.length;
  const pl = (k, one, many = one + "s") => `${k.toLocaleString()} ${k === 1 ? one : many}`;
  switch (cat) {
    case "photos": {
      const v = on.filter((e) => e.video).length;
      return [n - v ? pl(n - v, "photo") : "", v ? pl(v, "video") : ""].filter(Boolean).join(" and ") || "none";
    }
    case "messages": return pl(n, "chat");
    case "contacts": return pl(n, "contact");
    case "calls": return pl(n, "call");
    case "calendar": return pl(n, "event");
    case "apps": return pl(n, "app");
    case "whatsapp": {
      const f = on.reduce((k, e) => k + e.item.files.length, 0);
      return pl(f, "WhatsApp file");
    }
    default: return pl(n, "file");
  }
}
