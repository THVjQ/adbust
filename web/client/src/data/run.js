// The transfer itself: a source (Android phone or iPhone) feeding a sink
// (Android phone, iPhone over the Wi-Fi link, or a folder/USB drive).
// No DOM here; the page passes a `ui` object for progress.

import {
  appsHtml, buildIcs, buildVcf, callsCsv, callsHtml, callsXml, contactsCsv,
  displayName, ext, FOLDERS, isHeic, messagesCsv, messagesHtml, messagesOneFile,
  mimeOf, nameLookup, readmeHtml, smsBackupXml,
} from "./formats.js";
import * as iphone from "./iphone.js";
import { q } from "./parse.js";

const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const enc = (s) => new TextEncoder().encode(s);
/** "1 contact", "3 contacts" */
export const plural = (n, one, many = one + "s") => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const fileSafe = (s) => s.replace(/[^\w '.-]+/g, "").trim();

/** `dir + name`, or "name (2).ext"… if that's taken (case-insensitive). */
function freeName(dir, name, taken) {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const x = dot > 0 ? name.slice(dot) : "";
  let rel = dir + name;
  for (let i = 2; taken.has(rel.toLowerCase()); i++) rel = `${dir}${stem} (${i})${x}`;
  taken.add(rel.toLowerCase());
  return rel;
}

// ------------------------------------------------------------ sources

export class AndroidSource {
  constructor(phone) { this.phone = phone; this.kind = "android"; this._contacts = null; }
  get name() { return this.phone.name; }
  async prepare() {}
  async files(cat) {
    const list = await this.phone.listFiles(cat);
    return list.map((f) => ({
      cat, rel: f.rel, path: f.path, name: f.rel.split("/").pop(), size: f.size, mtime: f.mtime,
      heic: isHeic(f.rel), open: () => this.phone.readIter(f.path),
    }));
  }
  /** WhatsApp folders, each file ready to copy (see AndroidPhone.whatsapp). */
  async whatsapp() {
    return (await this.phone.whatsapp()).map((v) => ({
      ...v,
      files: v.files.map((f) => {
        const inner = f.rel.slice(v.base.length + 1);
        return {
          cat: "whatsapp", inner, path: f.path, name: inner.split("/").pop(), size: f.size,
          mtime: f.mtime, heic: false,
          rel: `Android/media/${v.pkg}/${v.dir}/${inner}`,     // where it goes on an Android phone
          wrel: `${v.dir}/${inner}`,                          // where it goes in a folder
          open: () => this.phone.readIter(f.path),
        };
      }),
    }));
  }
  async contacts() {
    if (!this._contacts) this._contacts = await this.phone.contacts();
    return this._contacts;
  }
  async names() {
    try { return nameLookup(await this.contacts()); } catch { return () => ""; }
  }
  async messages() { return this.phone.messages(await this.names()); }
  async calls() { return this.phone.calls(await this.names()); }
  async calendar() { return this.phone.calendar(); }
  async apps() { return this.phone.apps(); }
  /** Previews for the picker: entries → Map(key → {jpg, dur}). */
  async thumbs(ents) {
    const got = await this.phone.thumbs(ents.map((e) => ({ path: e.item.path, size: e.size })));
    const out = new Map();
    for (const e of ents) if (got.has(e.item.path)) out.set(e.key, got.get(e.item.path));
    return out;
  }
  async finish() { await this.phone.cleanup(); }
}

export class IPhoneSource {
  constructor(dev) { this.dev = dev; this.kind = "iphone"; this.job = null; this.res = null; }
  get name() { return this.dev.name || "iPhone"; }

  /** Runs the helper's export (photos off the phone, a backup for the rest). */
  async prepare(cats, ui) {
    const what = cats.filter((c) => ["photos", "contacts", "messages", "calls", "calendar", "apps"].includes(c));
    if (!what.length) { this.res = {}; return; }
    let password = "";
    for (;;) {
      const { job } = await iphone.startExport(this.dev.udid, what, password);
      this.job = job;
      const j = await iphone.waitJob(job, (j) => ui.helperJob(j), { signal: ui.signal });
      if (j.state === "done") { this.res = j.result; return; }
      if (j.state === "needs_password") {
        password = await ui.askPassword(j.message);
        if (!password) throw new Error("Skipped: the iPhone's backup password is needed for contacts, messages, calls and calendar.");
        continue;
      }
      throw new Error(j.message || `The iPhone copy ${j.state}.`);
    }
  }

  errorFor(cat) { return this.res?.errors?.[cat] || ""; }
  async files(cat) {
    if (cat !== "photos") return [];
    return (this.res?.photos || []).map((p) => ({
      cat, rel: p.rel, i: p.i, name: p.name, size: p.size, mtime: p.mtime, heic: p.heic,
      open: ({ jpg = false } = {}) => iphone.exportedFile(this.job, p.i, { jpg: jpg && p.heic }),
    }));
  }
  need(cat) {
    if (this.res?.[cat] === undefined) throw new Error(this.errorFor(cat) || "Not read from the iPhone.");
    return this.res[cat];
  }
  async contacts() { return this.need("contacts"); }
  async messages() {
    const names = nameLookup(this.res?.contacts || []);
    return this.need("messages").map((m) => ({ ...m, name: m.name || names(m.address) }));
  }
  async calls() {
    const names = nameLookup(this.res?.contacts || []);
    return this.need("calls").map((c) => ({ ...c, name: c.name || names(c.number) }));
  }
  async calendar() { return this.need("calendar"); }
  async apps() { return this.need("apps"); }
  attachment(a) { return iphone.exportedFile(this.job, a.i); }
  /** Previews (helper 1.2.0+; videos have none). */
  async thumbs(ents) {
    const out = new Map();
    let k = 0;
    const todo = ents.filter((e) => !e.video);
    const worker = async () => {
      while (k < todo.length) {
        const e = todo[k++];
        try {
          const blob = await iphone.thumbnail(this.job, e.item.i);
          if (blob.size) out.set(e.key, { blob });
        } catch { /* none */ }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return out;
  }
  async finish() { if (this.job) await iphone.finishExport(this.job); }
}

// ------------------------------------------------------------ sinks

/** A key for "is this contact already there": name + last 8 digits of a number. */
const contactKey = (c) => `${(c.fn || displayName(c)).toLowerCase().replace(/\s+/g, " ").trim()}|` +
  `${String(c.tel?.[0]?.value || c.email?.[0]?.value || "").replace(/[^\d@a-z.]/gi, "").slice(-8)}`;

export class AndroidSink {
  constructor(phone) { this.phone = phone; this.kind = "android"; this.scan = []; this.existing = null; this.taken = new Set(); }
  get name() { return this.phone.name; }

  /** Where a file lands on the new phone, or null to skip (already there). */
  async place(item, srcKind, asJpg) {
    if (!this.existing) {
      this.existing = await this.phone.existing(["DCIM", "Pictures", "Movies", "Music", "Podcasts",
        "Audiobooks", "Download", "Documents", "Recordings", "Voice Recorder", "Call", "Notifications",
        "Android/media/com.whatsapp", "Android/media/com.whatsapp.w4b"]);
      for (const k of this.existing.keys()) this.taken.add(k);
    }
    let rel;
    if (srcKind === "iphone") {
      let name = item.name;
      if (asJpg) name = name.replace(/\.(heic|heif)$/i, ".jpg");
      if (!asJpg && this.existing.get(`dcim/iphone/${name}`.toLowerCase()) === item.size) return null;
      rel = freeName("DCIM/iPhone/", name, this.taken);
    } else if (item.cat === "whatsapp") {
      // WhatsApp only finds its files under their own names: never "(2)".
      rel = item.rel;
      if (this.existing.get(rel.toLowerCase()) === item.size) return null;
    } else {
      rel = item.rel;
      const have = this.existing.get(rel.toLowerCase());
      if (have === item.size) return null;               // already copied (a re-run)
      const dir = rel.slice(0, rel.lastIndexOf("/") + 1);
      rel = freeName(dir, rel.slice(dir.length), this.taken);
    }
    return rel;
  }

  async file(item, srcKind) {
    // Android 10+ shows HEIC photos itself; older phones get JPG.
    const asJpg = srcKind === "iphone" && item.heic && this.phone.info.sdk < 29;
    const rel = await this.place(item, srcKind, asJpg);
    if (!rel) return "skipped";
    await this.phone.write(`/storage/emulated/0/${rel}`, item.open({ jpg: asJpg }), item.mtime);
    this.scan.push(rel);
    return "copied";
  }

  /**
   * Before WhatsApp's files go across: install WhatsApp on the new phone (the
   * old phone's copy of the app; else its Play Store page opens), and put
   * aside any chat backup the new phone already had so nothing is overwritten.
   */
  async whatsappPrepare(parts, srcPhone, srcApps, ui) {
    this.wa = [];
    const variants = [...new Map(parts.map((p) => [p.pkg, p])).values()];
    for (const v of variants) {
      const st = { pkg: v.pkg, name: v.name, dir: v.dir, backup: v.backup, had: false, installed: false, store: false, err: "" };
      st.had = await this.phone.isInstalled(v.pkg).catch(() => false);
      if (!st.had) {
        const a = srcApps.find((x) => x.id === v.pkg);
        if (a?.apks?.length) {
          try {
            ui.step(`Installing ${v.name} on the new phone…`);
            await this.phone.installApp(a.id, a.apks.map((p, k) => ({ size: a.apkSizes[k], source: srcPhone.readIter(p) })));
            st.installed = true;
          } catch (e) { st.err = e.message; }
        }
        if (!st.installed) {
          await this.phone.openStore(v.pkg).catch(() => {});
          st.store = true;
        }
      }
      // A chat backup already on the new phone that isn't this one (a re-run
      // brings the same files): keep it, renamed, rather than mix the two.
      const incoming = new Map(parts.filter((p) => p.pkg === v.pkg && p.part === "Chat backup")
        .flatMap((p) => p.files).map((f) => [f.inner.toLowerCase(), f.size]));
      const rel = `Android/media/${v.pkg}/${v.dir}/Databases`;
      const db = `/storage/emulated/0/${rel}`;
      const there = incoming.size ? await this.phone.existing([rel]).catch(() => new Map()) : new Map();
      const same = [...there].every(([k, size]) => incoming.get(k.slice(rel.length - "Databases".length)) === size);
      if (there.size && !same) {
        st.keptOld = `Databases-before-${stamp()}`;
        await this.phone.sh(`mv ${q(db)} ${q(db.replace(/Databases$/, st.keptOld))}`);
        if (this.existing) for (const k of [...this.existing.keys()])
          if (k.startsWith(`android/media/${v.pkg}/${v.dir}/databases/`.toLowerCase())) this.existing.delete(k);
      }
      this.wa.push(st);
    }
  }

  /** After the files: let WhatsApp use them and open it, ready to restore. */
  async whatsappFinish(copied) {
    const sdk = this.phone.info.sdk;
    const perms = [...(sdk >= 33 ? ["android.permission.READ_MEDIA_IMAGES", "android.permission.READ_MEDIA_VIDEO",
      "android.permission.READ_MEDIA_AUDIO", "android.permission.POST_NOTIFICATIONS"]
      : ["android.permission.READ_EXTERNAL_STORAGE", "android.permission.WRITE_EXTERNAL_STORAGE"]),
      "android.permission.READ_CONTACTS"];
    const lines = [];
    let opened = false;
    for (const st of this.wa || []) {
      const ready = st.had || st.installed;
      if (ready) await this.phone.grant(st.pkg, perms);
      if (ready && !opened) { await this.phone.launch(st.pkg).catch(() => {}); opened = st.pkg; }
      const when = st.backup ? ` (chats up to ${new Date(st.backup).toLocaleString("en-AU", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })})` : "";
      let t = `${st.name === "WhatsApp" ? "" : `${st.name}: `}${plural(copied[st.pkg] || 0, "file")} on the new phone${when}. `;
      if (st.installed) t += `Installed on the new phone${opened === st.pkg ? " and open" : ""}: enter the customer's number, verify it with the SMS code, then tap Restore when it finds the backup.`;
      else if (st.store) t += `Couldn't install it from the old phone${st.err ? ` (${st.err})` : ""}, so its Play Store page is open on the new phone: install it, open it, verify the number and tap Restore.`;
      else t += `It was already on the new phone. If it hasn't been set up there yet, open it, verify the number and tap Restore. If it has, the chats only come back after uninstalling it, copying WhatsApp again here and installing it again.`;
      if (!st.backup) t += " No chat backup was found on the old phone, so only the media came across.";
      if (st.keptOld) t += ` The new phone's own earlier backup was kept as ${st.keptOld}.`;
      lines.push(t);
    }
    if (lines.length) lines.push("If the customer turned on end-to-end encrypted backup, WhatsApp asks for that password or 64-digit key.");
    return { text: lines.join(" "), warn: true };
  }

  async contacts(list, ui) {
    let have = new Set();
    try {
      ui.step("Checking which contacts the new phone already has…");
      have = new Set((await this.phone.contacts()).map(contactKey));
    } catch { /* can't read them: add everything */ }
    const fresh = list.filter((c) => !have.has(contactKey(c)));
    if (!fresh.length) return { text: `All ${plural(list.length, "contact")} were already on the new phone.` };
    ui.step(`Adding ${plural(fresh.length, "contact")}…`);
    const r = await this.phone.addContacts(fresh, buildVcf(fresh));
    if (r.how === "file") {
      return { warn: true, text: `This phone didn't let us add them directly. Open the Files app → Download → "${r.file.split("/").pop()}" on the phone and tap Import.` };
    }
    const there = list.length - fresh.length;
    return { text: `${plural(r.added, "contact")} added${there ? `, ${plural(there, "was", "were")} already there`.replace(/^, (\d[\d,]*) /, ", $1 ") : ""}` +
                   `${r.failed ? `, ${r.failed} couldn't be added` : ""}.`, warn: r.failed > 0 };
  }

  async put(rel, text) {
    await this.phone.write(`/storage/emulated/0/${rel}`, enc(text));
    this.scan.push(rel);
  }

  async messages(list, from) {
    const { count, text } = smsBackupXml(list);
    await this.put(`SMSBackupRestore/sms-${stamp()}.xml`, text);
    // Everything (group chats, iMessages with photos) also as one readable page.
    const page = `Documents/Messages from ${fileSafe(from)} ${today()}.html`;
    await this.put(page, messagesOneFile(list, { phone: from }));
    const left = list.length - count;
    return { text: `${plural(count, "text")} ready for the SMS Backup & Restore app` +
                   (left ? ` (${plural(left, "group-chat or picture-only message")} can't go back into Messages)` : "") +
                   `. All of them are also in Documents → "${page.split("/").pop()}" to read.`, warn: true };
  }

  async calls(list) {
    await this.put(`SMSBackupRestore/calls-${stamp()}.xml`, callsXml(list));
    return { text: `${plural(list.length, "call")} ready for the SMS Backup & Restore app.`, warn: true };
  }

  async calendar(events, from) {
    const name = `Download/Calendar from ${fileSafe(from)} ${today()}.ics`;
    await this.put(name, buildIcs(events, { name: `From ${from}` }));
    return { text: `${plural(events.length, "event")} saved as "${name.split("/").pop()}" in Download: open it on the phone to import.`, warn: true };
  }

  async appList(apps, from, platform) {
    const name = `Download/Apps from ${fileSafe(from)}.html`;
    await this.put(name, appsHtml(apps, { phone: from, platform }));
    return { text: `List of ${plural(apps.length, "app")} saved in Download, with links to install them.` };
  }

  async installApps(apps, srcPhone, ui) {
    let ok = 0;
    const bad = [];
    for (const [i, a] of apps.entries()) {
      if (ui.signal.aborted) break;
      ui.step(`Installing ${a.label || a.id} (${i + 1} of ${apps.length})…`);
      ui.fraction((i) / apps.length);
      try {
        await this.phone.installApp(a.id, a.apks.map((p, k) => ({
          size: a.apkSizes[k], source: srcPhone.readIter(p) })));
        ok++;
      } catch (e) {
        bad.push(`${a.label || a.id}: ${e.message}`);
      }
    }
    return { text: `${ok} of ${plural(apps.length, "app")} installed.` + (bad.length ? ` Not installed: ${bad.join("; ")}` : ""),
             warn: bad.length > 0 };
  }

  async finish() {
    await this.phone.mediaScan(this.scan.filter((r) => /^(DCIM|Pictures|Movies|Music|Podcasts|Audiobooks|Recordings|Android\/media)\//.test(r)));
    await this.phone.cleanup();
  }
}

export class FolderSink {
  constructor(target) { this.t = target; this.kind = "folder"; this.sections = []; this.taken = new Map(); }
  get name() { return this.t.label; }

  async file(item, srcKind) {
    const asJpg = srcKind === "iphone" && item.heic;
    let rel = item.cat === "whatsapp" ? `${FOLDERS.whatsapp}/${item.wrel}` : `${FOLDERS[item.cat]}/${item.rel}`;
    if (asJpg) rel = rel.replace(/\.(heic|heif)$/i, ".jpg");
    else if ((await this.t.sizeOf(rel)) === item.size) return "skipped";
    await this.t.write(rel, item.open({ jpg: asJpg }));
    return "copied";
  }

  note(cat, summary) { this.sections.push({ cat, summary }); }

  async contacts(list) {
    await this.t.write("Contacts/contacts.vcf", buildVcf(list));
    await this.t.write("Contacts/contacts.csv", contactsCsv(list));
    return { text: `${plural(list.length, "contact")} saved (contacts.vcf and contacts.csv).` };
  }

  async messages(list, from, source) {
    let att = 0;
    const done = new Set();
    for (const m of list) {
      for (const a of m.attachments || []) {
        if (!source.attachment || done.has(a.file)) continue;
        done.add(a.file);
        try {
          await this.t.write(`Messages/attachments/${a.file}`, source.attachment(a));
          att++;
        } catch { /* one missing picture doesn't stop the rest */ }
      }
    }
    for (const f of messagesHtml(list, { phone: from })) await this.t.write(`Messages/${f.name}`, f.text);
    await this.t.write("Messages/messages.csv", messagesCsv(list));
    const x = smsBackupXml(list);
    await this.t.write(`Messages/sms-backup-restore-${stamp()}.xml`, x.text);
    return { text: `${plural(list.length, "message")} saved: open Messages/index.html to read them` + (att ? ` (with ${plural(att, "photo or attachment", "photos and attachments")})` : "") + "." };
  }

  async calls(list, from) {
    await this.t.write("Call history/calls.html", callsHtml(list, { phone: from }));
    await this.t.write("Call history/calls.csv", callsCsv(list));
    await this.t.write(`Call history/calls-backup-restore-${stamp()}.xml`, callsXml(list));
    return { text: `${plural(list.length, "call")} saved.` };
  }

  async calendar(events, from) {
    await this.t.write("Calendar/calendar.ics", buildIcs(events, { name: `From ${from}` }));
    return { text: `${plural(events.length, "event")} saved (calendar.ics).` };
  }

  async appList(apps, from, platform) {
    await this.t.write("Apps/apps.html", appsHtml(apps, { phone: from, platform }));
    return { text: `List of ${plural(apps.length, "app")} saved.` };
  }

  async finish(from) {
    if (this.sections.length)
      await this.t.write("READ ME.html", readmeHtml({ phone: from, sections: this.sections }));
  }
}

/**
 * The iPhone (or any phone browser) on the other end of a Link. Everything
 * is offered in a manifest; the phone asks for items in batches as the tech
 * taps Save, so nothing has to fit in the phone's memory at once.
 */
export class LinkSink {
  constructor(link) {
    this.link = link;
    this.kind = "iphone";
    this.items = new Map();       // id -> {meta, open}
    this.n = 0;
    this.sent = new Set();
    this.onProgress = () => {};
    this.busy = Promise.resolve();
  }

  offer(meta, open) {
    const id = `i${++this.n}`;
    this.items.set(id, { meta: { ...meta, id }, open });
    return id;
  }

  async file(item, srcKind) {
    // iPhones read HEIC, so originals go as they are.
    this.offer({ group: item.cat, name: item.name, size: item.size, mime: mimeOf(item.name),
                 date: (item.mtime || 0) * 1000 }, () => item.open({ jpg: false }));
    return "offered";
  }

  text(group, name, text, mime) {
    const bytes = enc(text);
    this.offer({ group, name, size: bytes.length, mime }, async function* () { yield bytes; });
  }

  async contacts(list) {
    this.text("contacts", "Contacts.vcf", buildVcf(list), "text/vcard");
    return { text: `${plural(list.length, "contact")} ready on the iPhone.` };
  }
  async messages(list, from) {
    this.text("messages", `Messages from ${from}.html`, messagesOneFile(list, { phone: from }), "text/html");
    return { text: `${plural(list.length, "message")} ready as a readable copy for the Files app.`, warn: true };
  }
  async calls() { return { text: "Skipped: an iPhone doesn't accept call history.", warn: true }; }
  async calendar(events, from) {
    this.text("calendar", "Calendar.ics", buildIcs(events, { name: `From ${from}` }), "text/calendar");
    return { text: `${plural(events.length, "event")} ready on the iPhone.` };
  }
  async appList(apps, from, platform) {
    this.text("apps", `Apps from ${from}.html`, appsHtml(apps, { phone: from, platform }), "text/html");
    return { text: `List of ${plural(apps.length, "app")} ready for the iPhone.` };
  }

  manifest(from) {
    return { op: "manifest", from, items: [...this.items.values()].map((x) => x.meta) };
  }

  /** Answer the phone's requests (called from the Link's onJson). */
  async handle(msg) {
    if (msg.op === "get") {
      this.busy = this.busy.then(() => this.serve(msg.ids || []));
      return this.busy;
    }
    if (msg.op === "saved") {
      for (const id of msg.ids || []) this.sent.add(id);
      this.onProgress(this.sent.size, this.items.size);
    }
  }

  async serve(ids) {
    for (const id of ids) {
      const it = this.items.get(id);
      if (!it) { await this.link.json({ op: "fail", id, msg: "gone" }); continue; }
      try {
        await this.link.json({ op: "file", id, size: it.meta.size, name: it.meta.name, mime: it.meta.mime });
        const cs = this.link.chunkSize;
        for await (const c of it.open()) {
          for (let o = 0; o < c.length; o += cs) await this.link.chunk({ id }, c.subarray(o, o + cs));
        }
        await this.link.json({ op: "eof", id });
      } catch (e) {
        await this.link.json({ op: "fail", id, msg: String(e?.message || e) }).catch(() => {});
      }
    }
  }
}

export { ext };
