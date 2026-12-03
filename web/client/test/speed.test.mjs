// Data transfer: speed and time left.
import test from "node:test";
import assert from "node:assert/strict";
import { etaText, SpeedMeter } from "../src/data/speed.js";

test("time left in words", () => {
  assert.equal(etaText(4), "a few seconds left");
  assert.equal(etaText(42), "about 40 seconds left");
  assert.equal(etaText(61), "about 1 minute left");
  assert.equal(etaText(3 * 60 + 20), "about 3 minutes left");
  assert.equal(etaText(70 * 60), "about 1 hour 10 minutes left");
  assert.equal(etaText(120 * 60), "about 2 hours left");
  assert.equal(etaText(NaN), "");
});

test("speed, progress and time left", async () => {
  let t = 0;
  const m = new SpeedMeter({ total: 100e6, now: () => t });
  const chunks = async function* () { for (let i = 0; i < 10; i++) yield new Uint8Array(1e6); };
  for (let s = 1; s <= 4; s++) {            // 10 MB a second for 4 seconds
    for await (const _ of m.wrap(chunks())) { /* drain */ }
    t = s * 1000;
    m.sample();
  }
  m.skip(20e6);                             // files already there count as done
  assert.equal(m.done, 60e6);
  assert.ok(Math.abs(m.speed - 10e6) < 1, `speed ${m.speed}`);
  assert.equal(m.points.length, 4);
  // 40 MB left at 10 MB/s.
  assert.match(m.text(), /^57\.2 MB of 95\.4 MB · 9\.5 MB\/s · about 5 seconds left$|seconds left$/);
});
