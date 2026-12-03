// Parsing what Android's own shell tools print. Pure, so it's tested under node.

/**
 * `content query --uri … --projection a:b:c` output → [{a,b,c}].
 *
 * The tool prints "Row: N a=1, b=2, c=free text" and never escapes anything,
 * so only the LAST column may hold free text (commas, "x=y", newlines). The
 * others must be numbers or other safe values. Callers query one free-text
 * column at a time and join on _id.
 */
export function parseRows(text, cols) {
  const out = [];
  const records = [];
  let cur = null;
  for (const line of String(text).replace(/\r\n?/g, "\n").split("\n")) {
    const m = /^Row: \d+ (.*)$/.exec(line);
    if (m) {
      if (cur !== null) records.push(cur);
      cur = m[1];
    } else if (cur !== null) {
      cur += "\n" + line;       // a newline inside the last (free-text) column
    }
  }
  if (cur !== null) records.push(cur);
  for (let rec of records) {
    const row = {};
    let ok = true;
    for (let i = 0; i < cols.length; i++) {
      const head = `${cols[i]}=`;
      if (!rec.startsWith(head)) { ok = false; break; }
      rec = rec.slice(head.length);
      if (i === cols.length - 1) {
        row[cols[i]] = rec.replace(/\n+$/, "");
      } else {
        const next = `, ${cols[i + 1]}=`;
        const j = rec.indexOf(next);
        if (j < 0) { ok = false; break; }
        row[cols[i]] = rec.slice(0, j);
        rec = rec.slice(j + 2);
      }
    }
    if (ok) {
      for (const k of cols) if (row[k] === "NULL") row[k] = null;
      out.push(row);
    }
  }
  return out;
}

/** "No result found." / permission errors from `content` → a reason, or "". */
export function contentError(text) {
  const t = String(text);
  if (/SecurityException|Permission Denial|not allowed|requires/i.test(t))
    return "denied";
  if (/Could not find provider|Unknown URI|IllegalArgument/i.test(t)) return "missing";
  if (/^Error|Exception/m.test(t) && !/^Row: /m.test(t)) return "error";
  return "";
}

/**
 * `find … -exec stat -c '%s %Y %n' {} +` → [{path, size, mtime}].
 * File names can hold spaces, so the name is everything after the 2nd space.
 */
export function parseStat(text) {
  const out = [];
  for (const line of String(text).split("\n")) {
    const m = /^(\d+) (\d+) (\/.+)$/.exec(line.replace(/\r$/, ""));
    if (m) out.push({ path: m[3], size: Number(m[1]), mtime: Number(m[2]) });
  }
  return out;
}

/** `pm list packages -3 -i` → Map(pkg → installer). */
export function parsePackages(text) {
  const m = new Map();
  for (const line of String(text).split("\n")) {
    const r = /^package:(\S+)(?:\s+installer=(\S*))?/.exec(line.trim());
    if (r) m.set(r[1], r[2] && r[2] !== "null" ? r[2] : "");
  }
  return m;
}

/** `pm path pkg` → ["/data/app/…/base.apk", …split apks]. */
export function parseApkPaths(text) {
  return String(text).split("\n").map((l) => l.trim())
    .filter((l) => l.startsWith("package:")).map((l) => l.slice(8))
    .filter((p) => /^\/[\w./~+=-]+\.apk$/.test(p));
}

/** `df -k /data/media` or `/storage/emulated/0` → free bytes, or 0. */
export function parseDfFree(text) {
  const lines = String(text).trim().split("\n").filter((l) => /\d/.test(l));
  const f = (lines.at(-1) || "").trim().split(/\s+/);
  // Filesystem 1K-blocks Used Available Use% Mounted
  const avail = Number(f[3]);
  return Number.isFinite(avail) ? avail * 1024 : 0;
}

// Android's call types → ours.
export const ANDROID_CALL = { 1: "in", 2: "out", 3: "missed", 4: "voicemail",
                              5: "rejected", 6: "blocked" };

/** Lookup keys for content://com.android.contacts/contacts/as_multi_vcard/…, in
 *  batches whose URI stays well under the shell's argument limit. */
export function vcardBatches(keys, maxLen = 3000) {
  const out = [];
  let cur = [];
  let len = 0;
  for (const k of keys) {
    if (!k) continue;
    if (cur.length && len + k.length + 1 > maxLen) {
      out.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(k);
    len += k.length + 1;
  }
  if (cur.length) out.push(cur);
  return out;
}

/** Single-quote for the Android shell. */
export const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** Thumbs output → Map(index → {jpg: Uint8Array, dur: ms}). */
export function parseThumbs(text) {
  const m = new Map();
  for (const line of String(text).split("\n")) {
    const r = /^t (\d+) (\d+) ([A-Za-z0-9+/=]+)\s*$/.exec(line);
    if (!r) continue;
    try {
      const bin = atob(r[3]);
      const b = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
      m.set(Number(r[1]), { jpg: b, dur: Number(r[2]) });
    } catch { /* bad line */ }
  }
  return m;
}
