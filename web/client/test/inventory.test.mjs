// Data transfer: what's on the old phone as pickable entries.
import test from "node:test";
import assert from "node:assert/strict";
import {
  albumOf, albums, chosen, describe, entries, grouped, matches, recommended, sizeOf,
} from "../src/data/inventory.js";
import { parseThumbs } from "../src/data/parse.js";

const f = (rel, size, mtime) => ({ rel, name: rel.split("/").pop(), size, mtime });

test("photos: newest first, grouped by month, albums people know", () => {
  const e = entries("photos", [
    f("DCIM/Camera/IMG_1.jpg", 10, 1690000000),                 // Jul 2023
    f("Pictures/Screenshots/S.png", 5, 1700000000),             // Nov 2023
    f("DCIM/100APPLE/IMG_0001.HEIC", 7, 1700000100),
    f("DCIM/Camera/VID.mp4", 20, 1690000100),
  ]);
  assert.deepEqual(e.map((x) => x.label), ["IMG_0001.HEIC", "S.png", "VID.mp4", "IMG_1.jpg"]);
  assert.deepEqual(grouped(e).map((g) => g.label), ["November 2023", "July 2023"]);
  assert.equal(e.find((x) => x.label === "VID.mp4").video, true);
  assert.deepEqual(albums(e).map((a) => `${a.name}:${a.n}`), ["Camera:2", "Camera roll:1", "Screenshots:1"]);
  assert.equal(albumOf("DCIM/x.jpg"), "Camera");
  assert.equal(albumOf("Pictures/WhatsApp Images/Sent/a.jpg"), "Sent");
  const sel = new Set([e[2].key, e[3].key]);
  assert.equal(sizeOf(e, sel), 30);
  assert.equal(describe("photos", e, sel), "1 photo and 1 video");
  assert.deepEqual(chosen("photos", e, sel).map((x) => x.rel).sort(), ["DCIM/Camera/IMG_1.jpg", "DCIM/Camera/VID.mp4"]);
});

test("files: grouped by folder", () => {
  const e = entries("files", [f("Download/b.pdf", 1, 1), f("Documents/Work/a.docx", 1, 1), f("Download/a.pdf", 1, 1)]);
  assert.deepEqual(grouped(e).map((g) => `${g.label}:${g.ents.length}`), ["Documents › Work:1", "Download:2"]);
});

test("contacts: A–Z, Google ones left out going Android → Android", () => {
  const e = entries("contacts", [
    { fn: "zed", tel: [{ value: "1" }] },
    { fn: "Amy", tel: [{ value: "0400" }], synced: "Google" },
    { fn: "", n: {}, org: "", tel: [] },
  ]);
  assert.deepEqual(e.map((x) => x.label), ["Amy", "zed", "(no name)"]);
  assert.equal(e[0].tag, "In Google");
  assert.equal(recommended("contacts", e, "android", "android").size, 2);
  assert.equal(recommended("contacts", e, "android", "folder").size, 3);
  assert.ok(matches(e[0], "0400") && !matches(e[0], "zzz"));
});

test("messages: one entry per chat, choosing a chat takes all its messages", () => {
  const msgs = [
    { thread: "t1", address: "+61400", name: "Jo", date: 1, text: "hi", attachments: [] },
    { thread: "t1", address: "+61400", name: "Jo", date: 3, text: "bye", attachments: [{ file: "a" }] },
    { thread: "t2", address: "TELSTRA", date: 2, text: "bill", attachments: [] },
  ];
  const e = entries("messages", msgs);
  assert.deepEqual(e.map((x) => x.label), ["Jo", "TELSTRA"]);
  assert.match(e[0].sub, /^2 messages · 1 photo\/files · last /);
  assert.equal(e[0].snippet, "bye");
  assert.deepEqual(chosen("messages", e, new Set(["t1"])).map((m) => m.text), ["hi", "bye"]);
  assert.equal(describe("messages", e, new Set(["t1"])), "1 chat");
});

test("apps: Play Store apps start unticked going Android → Android", () => {
  const e = entries("apps", [{ id: "a", label: "Side", installer: "", size: 5 },
                             { id: "b", label: "WhatsApp", installer: "com.android.vending", size: 9 }]);
  assert.deepEqual([...recommended("apps", e, "android", "android")], ["a"]);
  assert.deepEqual([...recommended("apps", e, "iphone", "folder")].sort(), ["a", "b"]);
  assert.equal(e[1].tag, "Play Store");
});

test("calls and calendar: newest first", () => {
  const c = entries("calls", [{ number: "1", date: 1e12, type: "in", duration: 75 },
                              { number: "2", name: "Bo", date: 2e12, type: "missed" }]);
  assert.equal(c[0].label, "Bo");
  assert.match(c[1].sub, /^Incoming · .* · 1m 15s$/);
  const ev = entries("calendar", [{ title: "A", start: 1e12 }, { title: "", start: 2e12, rrule: "x" }]);
  assert.equal(ev[0].label, "(no title)");
  assert.match(ev[0].sub, /repeats/);
});

test("phone previews parse", () => {
  const m = parseThumbs("t 0 0 /9j/AA==\nx 1\nt 2 61000 AQID\ngarbage\ndone\n");
  assert.deepEqual([...m.keys()], [0, 2]);
  assert.equal(m.get(2).dur, 61000);
  assert.deepEqual([...m.get(2).jpg], [1, 2, 3]);
});
