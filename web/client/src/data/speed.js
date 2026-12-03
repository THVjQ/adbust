// Transfer speed and time left, with a graph like Windows' copy dialog:
// speed (up) against how far through the copy we are (across).

import { humanSize } from "./formats.js";

/** "about 3 minutes left", "about 1 hour 10 minutes left", "a few seconds left" */
export function etaText(sec) {
  if (!isFinite(sec) || sec < 0) return "";
  if (sec < 10) return "a few seconds left";
  if (sec < 60) return `about ${Math.round(sec / 5) * 5} seconds left`;
  const m = Math.round(sec / 60);
  if (m < 60) return `about ${m} minute${m === 1 ? "" : "s"} left`;
  const h = Math.floor(m / 60), r = m % 60;
  return `about ${h} hour${h === 1 ? "" : "s"}${r ? ` ${r} minute${r === 1 ? "" : "s"}` : ""} left`;
}

export const rate = (bps) => `${humanSize(bps)}/s`;

export class SpeedMeter {
  /** total = bytes the copy will move; now() is swappable for tests. */
  constructor({ canvas, stats, total, now = () => performance.now() }) {
    Object.assign(this, { canvas, stats, total, now });
    this.copied = 0;           // bytes actually moved
    this.skipped = 0;          // bytes of files already there (count as done)
    this.points = [];          // [{x: 0..1, v: bytes/s}]
    this.t0 = now();
    this.lastT = this.t0;
    this.lastB = 0;
    this.speed = 0;            // smoothed bytes/s
    this.peak = 1;
    this.timer = null;
  }

  get done() { return this.copied + this.skipped; }

  start() {
    this.timer = setInterval(() => this.sample(), 500);
    this.draw();
  }
  stop() {
    clearInterval(this.timer);
    this.timer = null;
    this.sample(true);
  }

  add(n) { this.copied += n; }
  skip(n) { this.skipped += n; }

  /** Pass a file's chunks through, counting them. */
  async *wrap(src) {
    for await (const c of src) {
      this.add(c.length);
      yield c;
    }
  }

  sample(final = false) {
    const t = this.now();
    const dt = (t - this.lastT) / 1000;
    if (dt <= 0) return;
    const inst = (this.copied - this.lastB) / dt;
    this.lastT = t;
    this.lastB = this.copied;
    // Smooth over a few seconds so one big video doesn't make it jump about.
    this.speed = this.points.length ? this.speed * 0.75 + inst * 0.25 : inst;
    if (!final) {
      this.points.push({ x: Math.min(1, this.done / Math.max(1, this.total)), v: this.speed });
      this.peak = Math.max(this.peak, this.speed);
    }
    this.draw();
  }

  /** "1.2 GB of 4.5 GB · 23 MB/s · about 3 minutes left" */
  text() {
    const left = Math.max(0, this.total - this.done);
    const elapsed = (this.now() - this.t0) / 1000;
    // Average since the start, weighted towards now: steadier than either alone.
    const avg = elapsed > 0 ? this.copied / elapsed : 0;
    const est = this.speed > 0 && avg > 0 ? (this.speed + avg) / 2 : avg || this.speed;
    const parts = [`${humanSize(this.done)} of ${humanSize(this.total)}`];
    if (this.points.length >= 2) {
      parts.push(rate(this.speed));
      if (left > 0 && est > 0 && elapsed > 3) parts.push(etaText(left / est));
    }
    return parts.join(" · ");
  }

  draw() {
    if (this.stats) this.stats.textContent = this.text();
    const c = this.canvas;
    if (!c?.getContext) return;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth, h = c.clientHeight;
    if (!w || !h) return;
    if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const g = c.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const css = getComputedStyle(document.documentElement);
    const accent = css.getPropertyValue("--accent").trim() || "#6FB3DE";
    const line = css.getPropertyValue("--line").trim() || "#2E5470";
    const muted = css.getPropertyValue("--muted").trim() || "#8FA9BF";
    // Done part of the bar, behind the graph.
    const fx = Math.min(1, this.done / Math.max(1, this.total)) * w;
    g.fillStyle = line;
    g.globalAlpha = 0.35;
    g.fillRect(0, 0, fx, h);
    g.globalAlpha = 1;
    const top = this.peak * 1.15;
    const y = (v) => h - (v / top) * (h - 14);
    if (this.points.length) {
      g.beginPath();
      g.moveTo(0, h);
      for (const p of this.points) g.lineTo(p.x * w, y(p.v));
      g.lineTo(this.points.at(-1).x * w, h);
      g.closePath();
      g.fillStyle = accent;
      g.globalAlpha = 0.35;
      g.fill();
      g.globalAlpha = 1;
      g.beginPath();
      this.points.forEach((p, i) => (i ? g.lineTo(p.x * w, y(p.v)) : g.moveTo(p.x * w, y(p.v))));
      g.strokeStyle = accent;
      g.lineWidth = 2;
      g.stroke();
      // Current speed as a line across, labelled, like Windows.
      const cy = y(this.speed);
      g.setLineDash([4, 4]);
      g.strokeStyle = muted;
      g.lineWidth = 1;
      g.beginPath(); g.moveTo(0, cy); g.lineTo(w, cy); g.stroke();
      g.setLineDash([]);
      g.fillStyle = muted;
      g.font = "12px system-ui, sans-serif";
      g.textAlign = "right";
      g.fillText(`Speed: ${rate(this.speed)}`, w - 4, Math.max(12, cy - 4));
    }
    g.strokeStyle = line;
    g.strokeRect(0.5, 0.5, w - 1, h - 1);
  }
}
