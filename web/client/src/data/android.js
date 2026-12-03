// One Android phone over WebUSB, for the data-transfer page. Everything goes
// through Android's own shell tools (find, stat, content, pm) plus the small
// on-phone helper (adbust-applist.dex) for app names and adding contacts.
// Two of these can be connected at once (old phone → new phone).

import { Adb, AdbDaemonTransport } from "@yume-chan/adb";
import { AdbDaemonWebUsbDevice } from "@yume-chan/adb-daemon-webusb";
import AdbWebCredentialStore from "@yume-chan/adb-credential-web";
import { ReadableStream } from "@yume-chan/stream-extra";
import { parseVcf } from "./formats.js";
import {
  ANDROID_CALL, contentError, parseApkPaths, parseDfFree, parsePackages,
  parseRows, parseStat, parseThumbs, q, vcardBatches,
} from "./parse.js";

export const ROOT = "/storage/emulated/0";
const DEX = "/data/local/tmp/adbust-data.dex";
const TMP = "/data/local/tmp/adbust-xfer";

// Top-level folders on the phone's storage for each kind of data. Anything
// hidden (".thumbnails", ".trashed-…") and app-private Android/ is skipped.
export const DIRS = {
  photos: ["DCIM", "Pictures", "Movies"],
  music: ["Music", "Podcasts", "Audiobooks"],
  files: ["Download", "Documents", "Recordings", "Voice Recorder", "Call", "Notifications"],
};
// WhatsApp keeps a nightly chat backup and all its media in shared storage
// (Android/media/<pkg>/<dir>; plain <dir> on phones from before 2021), which
// is the one part of an app's data USB debugging can reach.
export const WHATSAPP = [
  { pkg: "com.whatsapp", name: "WhatsApp", dir: "WhatsApp" },
  { pkg: "com.whatsapp.w4b", name: "WhatsApp Business", dir: "WhatsApp Business" },
];
const PHOTO_EXT = /\.(jpe?g|png|gif|heic|heif|webp|dng|bmp|mp4|mov|m4v|3gp|mkv|webm|avi)$/i;

const credentials = new AdbWebCredentialStore("adbust");
const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, rej) =>
  setTimeout(() => rej(new Error(msg)), ms))]);
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : "");

export class AndroidPhone {
  /** `onAsk(text)` is told when the tech must do something on the phone. */
  static async connect(device, onAsk = () => {}) {
    let conn;
    try {
      conn = await withTimeout(device.connect(), 10000,
        "The phone isn't answering over USB. Unplug it and plug it back in.");
    } catch (e) {
      if (e instanceof AdbDaemonWebUsbDevice.DeviceBusyError ||
          /claim|busy|access/i.test(String(e?.message))) {
        throw new Error("Another program is using this phone's USB connection " +
          "(adb, Android Studio, Smart Switch, another tab with adbust open). " +
          "Close it, unplug the phone and plug it back in.");
      }
      throw e;
    }
    onAsk("Look at the phone and tap Allow (tick \"Always allow\").");
    const transport = await AdbDaemonTransport.authenticate({
      serial: device.serial, connection: conn, credentialStore: credentials,
    });
    const p = new AndroidPhone(new Adb(transport), device);
    await p.readInfo();
    return p;
  }

  constructor(adb, device) {
    this.adb = adb;
    this.device = device;
    this.serial = device?.serial || "";
    this.info = { maker: "", model: "", release: "", sdk: 0 };
    this.syncP = null;
    this.queue = Promise.resolve();
    this.dexReady = null;
    this.gone = false;
    adb.disconnected?.then?.(() => { this.gone = true; }, () => { this.gone = true; });
  }

  get platform() { return "android"; }
  get name() { return `${this.info.maker} ${this.info.model}`.trim() || "Android phone"; }
  get label() { return `${this.name} · Android ${this.info.release}`; }

  async sh(cmd) {
    return this.adb.subprocess.noneProtocol.spawnWaitText(cmd);
  }

  async readInfo() {
    const out = await this.sh("getprop ro.product.manufacturer; getprop ro.product.model; " +
      "getprop ro.build.version.release; getprop ro.build.version.sdk");
    const [maker, model, release, sdk] = out.trim().split(/\r?\n/);
    this.info = { maker: cap((maker || "").trim()), model: (model || "").trim(),
                  release: (release || "").trim(), sdk: Number(sdk) || 0 };
  }

  async close() {
    try { await this.syncP?.then((s) => s.dispose()); } catch { /* gone */ }
    try { await this.adb.close(); } catch { /* gone */ }
  }

  // ---------------------------------------------------------- sync (one at a time)

  /** Run `fn(sync)` with exclusive use of this phone's sync connection. */
  withSync(fn) {
    const run = this.queue.then(async () => {
      if (!this.syncP) this.syncP = this.adb.sync();
      const s = await this.syncP;
      return fn(s);
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * A file off the phone as an async iterable of chunks. Holds this phone's
   * sync connection until the file is read (or abandoned, which resets it).
   */
  async *readIter(path) {
    let release;
    const gate = new Promise((r) => { release = r; });
    const prev = this.queue;
    this.queue = prev.then(() => gate);
    await prev;
    let finished = false;
    try {
      if (!this.syncP) this.syncP = this.adb.sync();
      const s = await this.syncP;
      const r = s.read(path).getReader();
      for (;;) {
        const { done, value } = await r.read();
        if (done) { finished = true; return; }
        yield value;
      }
    } finally {
      if (!finished) {
        // Stopped half way: the sync socket is mid-file, so start a fresh one.
        const old = this.syncP;
        this.syncP = null;
        old?.then((x) => x.dispose()).catch(() => {});
      }
      release();
    }
  }

  /** Whole file as bytes (small files only). */
  async readBytes(path) {
    return this.withSync(async (s) => {
      const chunks = [];
      let n = 0;
      const r = s.read(path).getReader();
      for (;;) {
        const { done, value } = await r.read();
        if (done) break;
        chunks.push(value);
        n += value.length;
      }
      const out = new Uint8Array(n);
      let o = 0;
      for (const c of chunks) { out.set(c, o); o += c.length; }
      return out;
    });
  }

  /**
   * Stream a file off the phone, calling `onChunk(Uint8Array)` for each piece
   * (awaited, so the consumer sets the pace).
   */
  async readTo(path, onChunk) {
    return this.withSync(async (s) => {
      const r = s.read(path).getReader();
      for (;;) {
        const { done, value } = await r.read();
        if (done) break;
        await onChunk(value);
      }
    });
  }

  /**
   * Write a file onto the phone. `source` is an async iterable of
   * Uint8Array chunks, or a Uint8Array. `mtime` in seconds keeps the date.
   */
  async write(path, source, mtime) {
    const it = source instanceof Uint8Array ? [source][Symbol.iterator]()
      : source[Symbol.asyncIterator] ? source[Symbol.asyncIterator]() : source[Symbol.iterator]();
    const file = new ReadableStream({
      async pull(c) {
        const { done, value } = await it.next();
        if (done) c.close();
        else c.enqueue(value);
      },
      async cancel() { await it.return?.(); },
    });
    return this.withSync((s) => s.write({ filename: path, file, permission: 0o660,
                                          mtime: mtime ? Math.floor(mtime) : undefined }));
  }

  // ---------------------------------------------------------- files

  /** Every file of one kind: [{path, rel, size, mtime, cat}]. */
  async listFiles(cat) {
    const dirs = (DIRS[cat] || []).map((d) => `${ROOT}/${d}`);
    if (!dirs.length) return [];
    // Hidden folders/files and empty files are skipped; stat gives size, mtime, name.
    const out = await this.sh(`find ${dirs.map(q).join(" ")} -type f ` +
      `! -path '*/.*' -size +0 -exec stat -c '%s %Y %n' {} + 2>/dev/null`);
    return parseStat(out)
      .filter((f) => cat !== "photos" || PHOTO_EXT.test(f.path))
      .map((f) => ({ ...f, rel: f.path.slice(ROOT.length + 1), cat }));
  }

  /**
   * Previews for the picker: [{path, size}] → Map(path → {jpg: Uint8Array, dur}).
   * Made on the phone (Thumbs in the dex); if that can't run, small
   * JPEG/PNG/WebP photos are read whole and shrunk in the browser instead.
   */
  async thumbs(files) {
    const paths = files.map((f) => f.path);
    const out = new Map();
    if (!paths.length) return out;
    if (this.thumbsOk !== false) {
      try {
        await this.pushDex();
        const list = `${TMP}-thumbs.txt`;
        await this.write(list, new TextEncoder().encode(paths.join("\n") + "\n"));
        const text = await this.sh(`CLASSPATH=${DEX} app_process / Thumbs ${list} 2>/dev/null`);
        const got = parseThumbs(text);
        if (!/^done/m.test(text)) throw new Error("no previews");
        this.thumbsOk = true;
        for (const [i, t] of got) if (paths[i]) out.set(paths[i], t);
        return out;
      } catch {
        if (this.thumbsOk === undefined) this.thumbsOk = false;
      }
    }
    for (const { path: p, size } of files) {
      if (!/\.(jpe?g|png|webp|gif)$/i.test(p) || size > 8e6) continue;
      try { out.set(p, { jpg: await this.readBytes(p), dur: 0, full: true }); } catch { /* skip */ }
    }
    return out;
  }

  /** WhatsApp's folder(s): [{pkg, name, dir, base, files:[{path, rel, size, mtime}]}] */
  async whatsapp() {
    const out = [];
    for (const w of WHATSAPP) {
      for (const base of [`Android/media/${w.pkg}/${w.dir}`, w.dir]) {
        const text = await this.sh(`find ${q(`${ROOT}/${base}`)} -type f ! -path '*/.*' -size +0 ` +
                                   `-exec stat -c '%s %Y %n' {} + 2>/dev/null`);
        const files = parseStat(text).map((f) => ({ ...f, rel: f.path.slice(ROOT.length + 1) }));
        if (files.length) { out.push({ ...w, base, files }); break; }
      }
    }
    return out;
  }

  async isInstalled(pkg) {
    return /^package:/m.test(await this.sh(`pm path ${q(pkg)} 2>/dev/null`));
  }

  /** Runtime permissions an app would otherwise ask for on first start. */
  async grant(pkg, perms) {
    for (const p of perms) await this.sh(`pm grant ${q(pkg)} ${p} 2>&1`).catch(() => {});
  }

  /** Open an app on the phone's screen. */
  async launch(pkg) {
    return this.sh(`monkey -p ${q(pkg)} -c android.intent.category.LAUNCHER 1 2>&1`);
  }

  /** Open an app's store page on the phone. */
  async openStore(pkg) {
    return this.sh(`am start -a android.intent.action.VIEW -d ${q("market://details?id=" + pkg)} 2>&1`);
  }

  /** Existing files under the given relative folders: Map(rel.toLowerCase() → size). */
  async existing(relDirs) {
    const dirs = [...new Set(relDirs)].map((d) => `${ROOT}/${d}`);
    const m = new Map();
    if (!dirs.length) return m;
    const out = await this.sh(`find ${dirs.map(q).join(" ")} -type f ` +
      `-exec stat -c '%s %Y %n' {} + 2>/dev/null`);
    for (const f of parseStat(out)) m.set(f.path.slice(ROOT.length + 1).toLowerCase(), f.size);
    return m;
  }

  async freeBytes() {
    for (const p of [ROOT, "/data"]) {
      try {
        const n = parseDfFree(await this.sh(`df -k ${p} 2>/dev/null`));
        if (n) return n;
      } catch { /* next */ }
    }
    return 0;
  }

  /** Ask Android to index new photos/music so they show up in Gallery straight away. */
  async mediaScan(rels) {
    try {
      if (this.info.sdk >= 29) {
        await this.sh("content call --uri content://media --method scan_volume " +
                      "--arg external_primary 2>&1");
        return;
      }
      for (let i = 0; i < rels.length && i < 2000; i += 40) {
        await this.sh(rels.slice(i, i + 40).map((r) =>
          `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d ${q("file://" + ROOT + "/" + r)} >/dev/null 2>&1`).join("; "));
      }
    } catch { /* the phone finds them on its own later */ }
  }

  // ---------------------------------------------------------- content providers

  /** One `content query`, safe columns + ONE free-text column (last). */
  async query(uri, cols, where = "") {
    const out = await this.sh(`content query --uri ${uri} --projection ${cols.join(":")}` +
      (where ? ` --where ${q(where)}` : "") + " 2>&1");
    const err = contentError(out.split("\n").slice(0, 3).join("\n"));
    if (err && !/^Row: /m.test(out)) {
      const e = new Error(err === "denied" ? "This phone doesn't allow reading this over USB."
        : "Couldn't read this from the phone.");
      e.code = err;
      e.detail = out.slice(0, 300);
      throw e;
    }
    return parseRows(out, cols);
  }

  /** Several free-text columns: one query each, joined on `id`. */
  async queryText(uri, id, safe, text, where = "") {
    const base = await this.query(uri, [id, ...safe], where);
    const rows = new Map(base.map((r) => [r[id], { ...r }]));
    for (const col of text) {
      for (const r of await this.query(uri, [id, col], where)) {
        const row = rows.get(r[id]);
        if (row) row[col] = r[col];
      }
    }
    return [...rows.values()];
  }

  async countContacts() {
    return (await this.query("content://com.android.contacts/contacts", ["_id"])).length;
  }

  /** All contacts, as canonical objects. `synced` = in a Google/other account. */
  async contacts() {
    const rows = await this.query("content://com.android.contacts/contacts",
                                  ["_id", "lookup", "display_name"]);
    const raw = await this.query("content://com.android.contacts/raw_contacts",
      ["contact_id", "deleted", "account_type"]).catch(() => []);
    const acct = new Map();
    for (const r of raw) {
      if (r.deleted === "1") continue;
      const t = r.account_type || "";
      const local = !t || /local|phone|sim|vnd\.sec\.contact\.(phone|sim)/i.test(t);
      if (!acct.has(r.contact_id)) acct.set(r.contact_id, new Set());
      if (!local) acct.get(r.contact_id).add(/google/i.test(t) ? "Google" : t.split(".").pop());
    }
    const out = [];
    // Which account each contact lives in, by name (vCards don't say).
    const syncedByName = new Map();
    for (const r of rows) {
      const accounts = [...(acct.get(r._id) || [])];
      if (accounts.length) syncedByName.set((r.display_name || "").trim(), accounts.join(", "));
    }
    for (const batch of vcardBatches(rows.map((r) => r.lookup))) {
      const uri = "content://com.android.contacts/contacts/as_multi_vcard/" +
                  encodeURIComponent(batch.join(":"));
      let text = await this.sh(`content read --uri ${q(uri)} 2>&1`);
      if (!/BEGIN:VCARD/i.test(text)) {
        // Some phones won't do several at once: one at a time instead.
        text = "";
        for (const k of batch) {
          text += await this.sh(`content read --uri ${q("content://com.android.contacts/contacts/as_vcard/" +
                                                        encodeURIComponent(k))} 2>/dev/null`) + "\n";
        }
      }
      const cards = parseVcf(text);
      for (const c of cards) c.synced = syncedByName.get((c.fn || "").trim()) || "";
      out.push(...cards);
    }
    if (!out.length && rows.length) {
      const e = new Error("This phone didn't hand over its contacts over USB.");
      e.code = "denied";
      throw e;
    }
    return out;
  }

  /** Text messages (SMS). MMS picture/group messages aren't readable this way. */
  async messages(nameOf = () => "") {
    const rows = await this.queryText("content://sms", "_id",
      ["thread_id", "date", "type", "read"], ["address", "body"]);
    return rows.filter((r) => r.date).map((r) => ({
      thread: "t" + r.thread_id, address: (r.address || "").trim(),
      name: nameOf(r.address), date: Number(r.date), out: r.type !== "1",
      text: r.body || "", read: r.read !== "0", group: false, members: [], attachments: [],
    }));
  }

  async calls(nameOf = () => "") {
    const rows = await this.queryText("content://call_log/calls", "_id",
      ["date", "duration", "type"], ["number", "name"]);
    return rows.filter((r) => r.date).map((r) => ({
      number: (r.number || "").trim(), name: r.name || nameOf(r.number),
      date: Number(r.date), duration: Number(r.duration) || 0,
      type: ANDROID_CALL[r.type] || "in",
    }));
  }

  /** Events from calendars kept on the phone (synced ones come back by signing in). */
  async calendar() {
    const cals = await this.queryText("content://com.android.calendar/calendars", "_id",
      ["visible"], ["account_type", "calendar_displayName"]);
    const local = new Set(cals.filter((c) => /local/i.test(c.account_type || "") ||
                                             !(c.account_type || "")).map((c) => c._id));
    const synced = cals.filter((c) => !local.has(c._id))
      .map((c) => c.calendar_displayName).filter(Boolean);
    const ev = await this.queryText("content://com.android.calendar/events", "_id",
      ["calendar_id", "dtstart", "dtend", "allDay", "deleted"],
      ["duration", "rrule", "title", "eventLocation", "description"]);
    const events = ev.filter((e) => local.has(e.calendar_id) && e.deleted !== "1" && e.dtstart)
      .map((e) => {
        const start = Number(e.dtstart);
        let end = Number(e.dtend) || 0;
        const d = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(e.duration || "");
        if (!end && d) {
          end = start + ((+d[1] || 0) * 604800 + (+d[2] || 0) * 86400 + (+d[3] || 0) * 3600 +
                         (+d[4] || 0) * 60 + (+d[5] || 0)) * 1000;
        }
        return { uid: `android-${e._id}-${start}`, title: e.title || "", start, end,
                 allDay: e.allDay === "1", location: e.eventLocation || "",
                 notes: e.description || "", rrule: e.rrule || "" };
      });
    return { events, synced };
  }

  // ---------------------------------------------------------- apps

  async pushDex() {
    if (!this.dexReady) {
      this.dexReady = (async () => {
        const res = await fetch("adbust-applist.dex", { cache: "no-cache" });
        if (!res.ok) throw new Error("could not download the phone helper");
        await this.write(DEX, new Uint8Array(await res.arrayBuffer()));
      })();
      this.dexReady.catch(() => { this.dexReady = null; });
    }
    return this.dexReady;
  }

  /** Apps the customer installed: [{id, label, installer, apks:[path], size}]. */
  async apps() {
    const pk = parsePackages(await this.sh("pm list packages -3 -i 2>/dev/null"));
    const labels = new Map();
    try {
      await this.pushDex();
      const out = await this.sh(`CLASSPATH=${DEX} app_process / AppList 2>/dev/null`);
      for (const line of out.split("\n")) {
        const f = line.split("\t");
        if (f.length >= 2 && f[1] && f[1] !== f[0]) labels.set(f[0], f[1]);
      }
    } catch { /* names are a nicety */ }
    const apps = [];
    const ids = [...pk.keys()].sort();
    // pm path for all apps in a few shell calls, not one per app.
    for (let i = 0; i < ids.length; i += 25) {
      const chunk = ids.slice(i, i + 25);
      const out = await this.sh(chunk.map((id) => `echo "@@${id}"; pm path ${q(id)} 2>/dev/null`).join("; "));
      for (const part of out.split("@@").slice(1)) {
        const id = part.split("\n")[0].trim();
        const apks = parseApkPaths(part);
        if (!pk.has(id) || !apks.length) continue;
        apps.push({ id, label: labels.get(id) || "", installer: pk.get(id), apks, size: 0 });
      }
    }
    // Sizes, for the "how big is this" column.
    const all = apps.flatMap((a) => a.apks);
    const sizes = new Map();
    for (let i = 0; i < all.length; i += 80) {
      for (const f of parseStat(await this.sh(`stat -c '%s %Y %n' ${all.slice(i, i + 80).map(q).join(" ")} 2>/dev/null`)))
        sizes.set(f.path, f.size);
    }
    for (const a of apps) {
      a.apkSizes = a.apks.map((p) => sizes.get(p) || 0);
      a.size = a.apkSizes.reduce((n, x) => n + x, 0);
    }
    return apps;
  }

  /**
   * Install an app from APK files streamed from another phone.
   * `apks` = [{name, size, source}] where source is an async iterable of chunks.
   */
  async installApp(id, apks) {
    await this.sh(`rm -rf ${TMP}; mkdir -p ${TMP}`);
    try {
      const paths = [];
      for (let i = 0; i < apks.length; i++) {
        const p = `${TMP}/${i}.apk`;
        await this.write(p, apks[i].source);
        paths.push(p);
      }
      let out;
      if (this.info.sdk >= 24) {
        const total = apks.reduce((n, a) => n + a.size, 0);
        const created = await this.sh(`pm install-create -r -S ${total} 2>&1`);
        const sid = /\[(\d+)\]/.exec(created)?.[1];
        if (!sid) throw new Error(created.trim().slice(0, 200) || "install-create failed");
        for (let i = 0; i < paths.length; i++) {
          const w = await this.sh(`pm install-write -S ${apks[i].size} ${sid} ${i}.apk ${paths[i]} 2>&1`);
          if (!/Success/i.test(w)) {
            await this.sh(`pm install-abandon ${sid} 2>&1`);
            throw new Error(w.trim().slice(0, 200));
          }
        }
        out = await this.sh(`pm install-commit ${sid} 2>&1`);
      } else {
        out = await this.sh(`pm install -r ${paths[0]} 2>&1`);
      }
      if (!/Success/i.test(out)) {
        const m = /\[([A-Z_]+)[:\]]/.exec(out);
        throw new Error(m ? m[1].replace(/^INSTALL_(FAILED_)?/, "").replace(/_/g, " ").toLowerCase()
          : out.trim().slice(0, 200));
      }
    } finally {
      await this.sh(`rm -rf ${TMP}`).catch(() => {});
    }
  }

  // ---------------------------------------------------------- writing contacts

  /**
   * Add contacts as phone-only contacts. Returns {added, failed, how}.
   * If the phone won't let us add them directly, the .vcf goes into Download
   * and the tech opens it on the phone (how = "file").
   */
  async addContacts(contacts, vcfText) {
    const lines = contacts.map((c) => JSON.stringify(c)).join("\n") + "\n";
    try {
      await this.pushDex();
      await this.write(`${TMP}-contacts.jsonl`, new TextEncoder().encode(lines));
      const out = await this.sh(`CLASSPATH=${DEX} app_process / DataTool --add-contacts ` +
                                `${TMP}-contacts.jsonl 2>&1`);
      const done = /^done (\d+) (\d+)/m.exec(out);
      if (done && Number(done[1]) > 0) {
        return { added: Number(done[1]), failed: Number(done[2]), how: "direct" };
      }
    } catch { /* fall back to the file */ } finally {
      await this.sh(`rm -f ${TMP}-contacts.jsonl`).catch(() => {});
    }
    const name = `Download/Contacts from old phone ${new Date().toISOString().slice(0, 10)}.vcf`;
    await this.write(`${ROOT}/${name}`, new TextEncoder().encode(vcfText));
    await this.mediaScan([name]);
    return { added: 0, failed: 0, how: "file", file: name };
  }

  async cleanup() {
    this.dexReady = null;          // removed below; push it again next time
    await this.sh(`rm -rf ${TMP} ${TMP}-contacts.jsonl ${TMP}-thumbs.txt ${DEX}`).catch(() => {});
  }
}
