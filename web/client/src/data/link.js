// The link between the PC page and a phone's browser (an iPhone receiving
// photos and contacts). Both open the same "room" on our server, which only
// passes along opaque encrypted messages. They use it to set up a direct
// WebRTC connection over the shop's Wi-Fi; if that can't be made (a guest
// network that keeps devices apart), the data itself goes through the room,
// still encrypted, just slower.
//
// The AES key is made on the PC and travels only in the QR code's #fragment,
// which browsers never send to any server.

const b64u = {
  enc(u8) {
    let s = "";
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  dec(s) {
    const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
    const u8 = new Uint8Array(b.length);
    for (let i = 0; i < b.length; i++) u8[i] = b.charCodeAt(i);
    return u8;
  },
};
export { b64u };

export async function newKey() {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  return { text: b64u.enc(raw), key: await importKey(b64u.enc(raw)) };
}

export function importKey(text) {
  return crypto.subtle.importKey("raw", b64u.dec(text), "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function seal(key, bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, bytes));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return b64u.enc(out);
}

export async function unseal(key, text) {
  const all = b64u.dec(text);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.subarray(0, 12) },
                                                    key, all.subarray(12)));
}

// Frames inside a sealed relay message: 1 byte kind, then the body.
const K_JSON = 1, K_BIN = 2;

export const CHUNK = 64 * 1024;          // what one data-channel message carries
const RELAY_CHUNK = 512 * 1024;           // what one relayed message carries
const HIGH_WATER = 4 * 1024 * 1024;
const P2P_TIMEOUT = 15000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * new Link({room, role: "a"|"b", key, base, onJson, onBinary, onState})
 *   role "a" = the PC (sends the data), "b" = the phone.
 *   onState(state, detail): connecting | direct | relay | closed | error
 */
export class Link {
  constructor({ room, role, key, base = "", onJson, onBinary, onState }) {
    Object.assign(this, { room, role, key, base, onJson, onBinary,
                          onState: onState || (() => {}) });
    this.other = role === "a" ? "b" : "a";
    this.mode = "connecting";
    this.closed = false;
    this.pc = null;
    this.dc = null;
    this.sendQ = Promise.resolve();
    this.inQ = Promise.resolve();
    this.p2pTimer = null;
  }

  url(box) { return `${this.base}api/xfer/${this.room}/${box}`; }

  setMode(m, detail) {
    this.mode = m;
    this.onState(m, detail);
  }

  async start() {
    this.poll();
    if (this.role === "b") await this.post({ sig: "hello", ua: navigator.userAgent });
  }

  // ---------------------------------------------------------- room (server)

  async post(obj, bin) {
    // A relay message: [kind][json] or [kind][4-byte json length][json][binary]
    const j = new TextEncoder().encode(JSON.stringify(obj));
    let body;
    if (bin) {
      body = new Uint8Array(1 + 4 + j.length + bin.length);
      body[0] = K_BIN;
      new DataView(body.buffer).setUint32(1, j.length);
      body.set(j, 5);
      body.set(bin, 5 + j.length);
    } else {
      body = new Uint8Array(1 + j.length);
      body[0] = K_JSON;
      body.set(j, 1);
    }
    const msg = await seal(this.key, body);
    for (let tries = 0; !this.closed; tries++) {
      const res = await fetch(this.url(this.other), { method: "POST", body: msg,
        headers: { "Content-Type": "text/plain" } }).catch(() => null);
      if (res?.ok) return;
      if (res?.status === 410) { this.fail("The other side has gone (link expired)."); return; }
      if (tries > 120) { this.fail("Lost touch with the server."); return; }
      await sleep(res?.status === 429 ? 400 : 1000);   // box full: the other side is catching up
    }
  }

  async poll() {
    let errors = 0;
    while (!this.closed) {
      let doc;
      try {
        this.pollCtl = new AbortController();
        const res = await fetch(this.url(this.role) + "?wait=25", { cache: "no-store",
                                                                   signal: this.pollCtl.signal });
        if (res.status === 410) { this.fail("This link has expired. Start again."); return; }
        if (!res.ok) throw new Error(String(res.status));
        doc = await res.json();
        errors = 0;
      } catch {
        if (this.closed) return;
        if (++errors > 30) { this.fail("Lost touch with the server."); return; }
        await sleep(1000);
        continue;
      }
      for (const m of doc.msgs || []) {
        let body;
        try {
          body = await unseal(this.key, m);
        } catch {
          continue;                 // not ours (wrong key): ignore
        }
        let obj, bin = null;
        if (body[0] === K_BIN) {
          const n = new DataView(body.buffer, body.byteOffset).getUint32(1);
          obj = JSON.parse(new TextDecoder().decode(body.subarray(5, 5 + n)));
          bin = body.subarray(5 + n);
        } else {
          obj = JSON.parse(new TextDecoder().decode(body.subarray(1)));
        }
        if (obj.sig) await this.signal(obj);
        else await this.deliver(obj, bin);
      }
    }
  }

  async deliver(obj, bin) {
    // Keep delivery in order even when handlers are async.
    this.inQ = this.inQ.then(() => (bin ? this.onBinary?.(obj, bin) : this.onJson?.(obj)))
      .catch((e) => console.error(e));
    return this.inQ;
  }

  // ---------------------------------------------------------- WebRTC

  async signal(m) {
    if (m.sig === "hello" && this.role === "a") {
      // The phone is here. (Again, if it reloaded: start over.)
      this.dropP2P();
      this.setMode("connecting");
      this.onJson?.({ op: "peer", ua: m.ua });
      this.offer();
    } else if (m.sig === "offer" && this.role === "b") {
      this.dropP2P();
      this.makePc();
      await this.pc.setRemoteDescription({ type: "offer", sdp: m.sdp });
      const ans = await this.pc.createAnswer();
      await this.pc.setLocalDescription(ans);
      await this.post({ sig: "answer", sdp: ans.sdp });
    } else if (m.sig === "answer" && this.role === "a" && this.pc) {
      await this.pc.setRemoteDescription({ type: "answer", sdp: m.sdp }).catch(() => {});
    } else if (m.sig === "ice" && this.pc) {
      await this.pc.addIceCandidate(m.c).catch(() => {});
    } else if (m.sig === "relay") {
      this.useRelay(m.why || "");
    } else if (m.sig === "bye") {
      this.close(true);
    }
  }

  makePc() {
    this.pc = new RTCPeerConnection({
      // STUN only helps when both are behind the same router with hairpinning;
      // on one LAN the local candidates do the work.
      iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }],
    });
    this.pc.onicecandidate = (e) => {
      if (e.candidate) this.post({ sig: "ice", c: e.candidate.toJSON() });
    };
    this.pc.ondatachannel = (e) => this.useChannel(e.channel);
    this.pc.onconnectionstatechange = () => {
      const s = this.pc?.connectionState;
      if ((s === "failed" || s === "disconnected") && this.mode === "direct") {
        this.useRelay("the Wi-Fi link dropped");
        if (this.role === "a") this.post({ sig: "relay", why: "dropped" });
      }
    };
  }

  async offer() {
    if (globalThis.__dataTest?.forceRelay) {        // test harness: no WebRTC
      await this.post({ sig: "relay", why: "test" });
      this.useRelay("test");
      return;
    }
    this.makePc();
    this.useChannel(this.pc.createDataChannel("x", { ordered: true }));
    const o = await this.pc.createOffer();
    await this.pc.setLocalDescription(o);
    await this.post({ sig: "offer", sdp: o.sdp });
    clearTimeout(this.p2pTimer);
    this.p2pTimer = setTimeout(() => {
      if (this.mode !== "direct" && !this.closed) {
        this.post({ sig: "relay", why: "no direct Wi-Fi link" });
        this.useRelay("no direct Wi-Fi link");
      }
    }, P2P_TIMEOUT);
  }

  useChannel(dc) {
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = 1024 * 1024;
    dc.onopen = () => {
      this.dc = dc;
      clearTimeout(this.p2pTimer);
      this.setMode("direct");
      if (this.role === "b") this.onJson?.({ op: "ready" });
      else this.onJson?.({ op: "linked" });
    };
    let pending = null;
    dc.onmessage = (e) => {
      if (typeof e.data === "string") {
        const obj = JSON.parse(e.data);
        if (obj.op === "chunk") { pending = obj; return; }
        this.deliver(obj, null);
      } else {
        this.deliver(pending || { op: "chunk" }, new Uint8Array(e.data));
        pending = null;
      }
    };
    dc.onclose = () => {
      if (this.dc === dc) this.dc = null;
      if (!this.closed && this.mode === "direct") this.useRelay("the Wi-Fi link closed");
    };
  }

  dropP2P() {
    clearTimeout(this.p2pTimer);
    try { this.dc?.close(); } catch { /* */ }
    try { this.pc?.close(); } catch { /* */ }
    this.dc = null;
    this.pc = null;
  }

  useRelay(why) {
    if (this.mode === "relay") return;
    this.dropP2P();
    this.setMode("relay", why);
    if (this.role === "b") this.onJson?.({ op: "ready" });
    else this.onJson?.({ op: "linked" });
  }

  // ---------------------------------------------------------- sending

  /** Bytes a single chunk() call should carry in the current mode. */
  get chunkSize() { return this.mode === "direct" ? CHUNK : RELAY_CHUNK; }

  json(obj) {
    this.sendQ = this.sendQ.then(() => this._send(obj, null));
    return this.sendQ;
  }

  /** Binary chunk with a small header object (e.g. {op:"chunk", id}). */
  chunk(head, bytes) {
    this.sendQ = this.sendQ.then(() => this._send(head, bytes));
    return this.sendQ;
  }

  async _send(obj, bin) {
    if (this.closed) throw new Error("link closed");
    if (this.mode === "direct" && this.dc?.readyState === "open") {
      const dc = this.dc;
      if (dc.bufferedAmount > HIGH_WATER) {
        await new Promise((r) => {
          const done = () => { dc.removeEventListener("bufferedamountlow", done); r(); };
          dc.addEventListener("bufferedamountlow", done);
          setTimeout(done, 5000);
        });
      }
      if (bin) {
        dc.send(JSON.stringify({ ...obj, op: "chunk" }));
        dc.send(bin);
      } else {
        dc.send(JSON.stringify(obj));
      }
      return;
    }
    await this.post(bin ? { ...obj, op: "chunk" } : obj, bin);
  }

  fail(msg) {
    if (this.closed) return;
    this.closed = true;
    this.pollCtl?.abort();
    this.dropP2P();
    this.setMode("error", msg);
  }

  async close(fromOther = false) {
    if (this.closed) return;
    if (!fromOther) await this.post({ sig: "bye" }).catch(() => {});
    this.closed = true;
    this.pollCtl?.abort();
    this.dropP2P();
    this.setMode("closed");
    if (this.role === "a") fetch(this.url("a") + "/close", { method: "POST" }).catch(() => {});
  }
}

/** PC side: make a room and its key. → {room, keyText, key, url} */
export async function createRoom(base = "") {
  const res = await fetch(`${base}api/xfer`, { method: "POST" });
  if (!res.ok) throw new Error("Couldn't set up the phone link (server busy). Try again in a minute.");
  const { room } = await res.json();
  const { text, key } = await newKey();
  const url = new URL(`data?r=${room}#${text}`, location.origin + "/").toString();
  return { room, keyText: text, key, url };
}
