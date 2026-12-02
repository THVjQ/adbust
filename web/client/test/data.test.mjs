// Data transfer: the pure parts (formats, Android output parsing, what-goes-where).
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildIcs, buildVcf, callsXml, contactsCsv, csv, fold, messagesHtml, nameLookup,
  parseVcf, safeName, smsBackupXml, threads, uniqueName,
} from "../src/data/formats.js";
import {
  contentError, parseApkPaths, parseDfFree, parsePackages, parseRows, parseStat, q, vcardBatches,
} from "../src/data/parse.js";
import { capability, checklist, defaults } from "../src/data/plan.js";

const ANDROID_21 = [
  "BEGIN:VCARD", "VERSION:2.1",
  "N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:M=C3=BCller;J=C3=BCrgen;;;",
  "FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:J=C3=BCrgen M=C3=BCller",
  "TEL;CELL:+61 400 111 222", "TEL;HOME:02 6600 0000",
  "EMAIL;WORK:jm@example.com",
  "item1.ADR;HOME:;;1 Main St;Coffs Harbour;NSW;2450;Australia",
  "NOTE;ENCODING=QUOTED-PRINTABLE:line one=0D=0A=",
  "line two",
  "BDAY:1990-05-17",
  "PHOTO;ENCODING=BASE64;JPEG:/9j/4AAQ",
  " SkZJRg==",
  "",
  "END:VCARD",
  "BEGIN:VCARD", "VERSION:3.0", "N:;;;;", "FN:", "TEL;TYPE=CELL:0400 000 000", "END:VCARD",
  "BEGIN:VCARD", "VERSION:3.0", "N:;;;;", "END:VCARD",
].join("\r\n");

test("vCard 2.1 from Android: quoted-printable, folding, photo, types", () => {
  const c = parseVcf(ANDROID_21);
  assert.equal(c.length, 2);                    // the empty card is dropped
  assert.equal(c[0].fn, "Jürgen Müller");
  assert.deepEqual(c[0].n, { family: "Müller", given: "Jürgen", middle: "", prefix: "", suffix: "" });
  assert.deepEqual(c[0].tel.map((t) => t.type), ["mobile", "home"]);
  assert.equal(c[0].email[0].type, "work");
  assert.equal(c[0].adr[0].city, "Coffs Harbour");
  assert.equal(c[0].note, "line one\r\nline two");
  assert.equal(c[0].bday, "1990-05-17");
  assert.equal(c[0].photo.b64, "/9j/4AAQSkZJRg==");
  assert.equal(c[1].fn, "0400 000 000");        // nameless contact named by its number
});

test("vCard round trip keeps the awkward characters", () => {
  const src = [{ fn: "O'Brien, Pat; Jr", n: { family: "O'Brien", given: "Pat", middle: "", prefix: "", suffix: "Jr" },
    org: "A, B; C", title: "", tel: [{ type: "mobile", value: "+61400" }], email: [{ type: "home", value: "p@x.com" }],
    adr: [{ type: "work", street: "Unit 1\n2 Long Rd", city: "Coffs", region: "NSW", code: "2450", country: "AU" }],
    url: ["https://x.com/a,b"], bday: "--05-17", note: "multi\nline 😀 " + "x".repeat(120), photo: null }];
  const back = parseVcf(buildVcf(src));
  assert.equal(back.length, 1);
  const b = back[0];
  assert.equal(b.fn, src[0].fn);
  assert.equal(b.org, "A, B; C");
  assert.equal(b.adr[0].street, "Unit 1\n2 Long Rd");
  assert.equal(b.adr[0].type, "work");
  assert.equal(b.url[0], "https://x.com/a,b");
  assert.equal(b.bday, "--05-17");
  assert.equal(b.note, src[0].note);
  // every physical line is at most 75 bytes
  for (const line of buildVcf(src).split("\r\n")) assert.ok(new TextEncoder().encode(line).length <= 75, line);
});

test("fold never splits a multi-byte character", () => {
  const s = "NOTE:" + "é😀".repeat(40);
  const out = fold(s);
  assert.equal(out.replace(/\r\n /g, ""), s);
});

test("contacts CSV is Excel-safe", () => {
  const text = contactsCsv([{ fn: "=HYPERLINK(1)", n: {}, org: "", title: "", tel: [{ type: "mobile", value: "+61" }],
    email: [], adr: [], url: [], bday: "", note: 'say "hi", ok', photo: null }]);
  assert.ok(text.startsWith("﻿"));
  assert.match(text, /'=HYPERLINK/);
  assert.match(text, /"say ""hi"", ok"/);
});

test("SMS Backup & Restore XML escapes and skips group chats", () => {
  const msgs = [
    { address: "+61400", date: 1700000000000, out: false, text: 'a & b < "c"\nnext', read: true },
    { address: "+61400", date: 1700000001000, out: true, text: "sent", read: true, name: "Jo" },
    { address: "", date: 1700000002000, out: false, text: "group", group: true, members: ["a", "b"] },
  ];
  const { count, text } = smsBackupXml(msgs);
  assert.equal(count, 2);
  assert.match(text, /<smses count="2">/);
  assert.match(text, /body="a &amp; b &lt; &quot;c&quot;&#10;next"/);
  assert.match(text, /type="2" subject="null" body="sent"/);
  assert.doesNotMatch(text, /group/);
  assert.match(callsXml([{ number: "0400", date: 1, duration: 61.4, type: "missed" }]), /type="3"/);
});

test("readable messages: index plus a page per conversation", () => {
  const msgs = [
    { thread: "t1", address: "+61400", name: "Jo", date: 1700000000000, out: false, text: "<b>hi</b>" },
    { thread: "t1", address: "+61400", name: "Jo", date: 1700000100000, out: true, text: "yo",
      attachments: [{ name: "IMG.jpeg", file: "a1-IMG 1.jpeg", mime: "image/jpeg" }] },
    { thread: "t2", address: "+61500", date: 1600000000000, out: false, text: "old" },
  ];
  const files = messagesHtml(msgs);
  assert.equal(files[0].name, "index.html");
  assert.equal(files.length, 3);
  assert.ok(files.findIndex((f) => f.name === "Jo.html") === 1);   // newest conversation first
  const jo = files.find((f) => f.name === "Jo.html").text;
  assert.match(jo, /&lt;b&gt;hi&lt;\/b&gt;/);
  assert.match(jo, /src="attachments\/a1-IMG%201\.jpeg"/);
  assert.equal(threads(msgs)[0].key, "t1");
});

test("calendar ics: all-day, timed, recurrence, escaping", () => {
  const ics = buildIcs([
    { title: "Dentist, then shops", start: Date.UTC(2026, 11, 3, 1, 30), end: Date.UTC(2026, 11, 3, 2), location: "Coffs; NSW" },
    { title: "Holiday", start: Date.UTC(2026, 11, 24), end: Date.UTC(2026, 11, 26), allDay: true, rrule: "FREQ=YEARLY" },
    { title: "bad rule", start: 1, rrule: "FREQ=DAILY\r\nBEGIN:VEVENT" },
  ]);
  assert.match(ics, /SUMMARY:Dentist\\, then shops/);
  assert.match(ics, /LOCATION:Coffs\\; NSW/);
  assert.match(ics, /DTSTART:20261203T013000Z/);
  assert.match(ics, /DTSTART;VALUE=DATE:20261224\r\nDTEND;VALUE=DATE:20261226/);
  assert.match(ics, /RRULE:FREQ=YEARLY/);
  assert.equal((ics.match(/RRULE/g) || []).length, 1);           // the injected one is dropped
  assert.equal((ics.match(/BEGIN:VEVENT/g) || []).length, 3);
});

test("names: safe on Windows/FAT32, unique", () => {
  assert.equal(safeName('a<b>:c"/d\\e|f?g*'), "a_b_c_d_e_f_g_");
  assert.equal(safeName("CON.txt"), "_CON.txt");
  assert.equal(safeName("..."), "file");
  const taken = new Set();
  assert.equal(uniqueName("IMG.jpg", taken), "IMG.jpg");
  assert.equal(uniqueName("img.JPG", taken), "img (2).JPG");
});

test("name lookup matches numbers in different formats", () => {
  const f = nameLookup([{ fn: "Jo", tel: [{ value: "0400 111 222" }], email: [] }]);
  assert.equal(f("+61400111222"), "Jo");
  assert.equal(f("0400-111-222"), "Jo");
  assert.equal(f("+61499999999"), "");
});

test("content query output: free-text last column, multi-line, NULL", () => {
  const out = [
    "Row: 0 _id=5, thread_id=2, body=Hi, are you there?",
    "Line two, address=nope",
    "Row: 1 _id=6, thread_id=3, body=NULL",
    "Row: 2 garbage",
  ].join("\n");
  const rows = parseRows(out, ["_id", "thread_id", "body"]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].body, "Hi, are you there?\nLine two, address=nope");
  assert.equal(rows[1].body, null);
  assert.equal(contentError("Error while accessing provider:sms\njava.lang.SecurityException: Permission Denial"), "denied");
  assert.equal(contentError("Row: 0 _id=1"), "");
});

test("stat, pm, df parsing", () => {
  assert.deepEqual(parseStat("1234 1700000000 /storage/emulated/0/DCIM/Camera/My photo 1.jpg\nbad line\n"),
    [{ path: "/storage/emulated/0/DCIM/Camera/My photo 1.jpg", size: 1234, mtime: 1700000000 }]);
  const pk = parsePackages("package:com.a  installer=com.android.vending\npackage:com.b installer=null\n");
  assert.equal(pk.get("com.a"), "com.android.vending");
  assert.equal(pk.get("com.b"), "");
  assert.deepEqual(parseApkPaths("package:/data/app/~~x==/com.a-1/base.apk\npackage:/data/app/~~x==/com.a-1/split_config.arm64_v8a.apk\n"),
    ["/data/app/~~x==/com.a-1/base.apk", "/data/app/~~x==/com.a-1/split_config.arm64_v8a.apk"]);
  assert.equal(parseDfFree("Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/fuse 100 50 40 50% /storage/emulated\n"), 40 * 1024);
  assert.equal(q("it's"), `'it'\\''s'`);
  assert.deepEqual(vcardBatches(["aaaa", "bbbb", "cccc"], 10), [["aaaa", "bbbb"], ["cccc"]]);
});

test("what can go where", () => {
  assert.equal(capability("iphone", "android", "music").can, "no");
  assert.equal(capability("android", "iphone", "messages").can, "partial");
  assert.equal(capability("iphone", "iphone", "messages").can, "no");
  assert.equal(capability("android", "android", "apps").can, "yes");
  assert.equal(capability("iphone", "folder", "messages").can, "yes");
  assert.ok(!defaults("iphone", "android").includes("music"));
  assert.ok(!defaults("android", "android").includes("apps"));       // picked by hand
  assert.ok(defaults("android", "folder").includes("apps"));
  assert.ok(checklist("iphone", "android").some((l) => /iMessage/.test(l)));
  assert.ok(checklist("android", "iphone").some((l) => /Move to iOS/.test(l)));
  assert.ok(!checklist("android", "folder").some((l) => /WhatsApp/.test(l)));
});

test("csv helper", () => {
  assert.equal(csv([["a", "b,c"]]), '﻿a,"b,c"\r\n');
});
