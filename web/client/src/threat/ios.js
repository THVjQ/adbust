// Talking to the SOS iOS Helper on 127.0.0.1. A web page can't reach an
// iPhone itself, so a small helper on the shop PC does it and this page asks
// it over HTTP. If the helper isn't running, the fetches simply fail fast.

export const HELPER_PORT = 47320;
export const HELPER_URL = `http://127.0.0.1:${HELPER_PORT}`;
// Bump when the page starts relying on something a newer helper added.
export const MIN_HELPER_VERSION = "1.3.1";
export const DOWNLOAD_URL =
  "https://github.com/THVjQ/adbust/releases/latest/download/SOS-iOS-Helper-Setup.exe";
export const DOWNLOAD_MAC_URL =
  "https://github.com/THVjQ/adbust/tree/main/ios-helper#macos";
export const APPLE_VENDOR = 0x05ac;

const TOKEN_KEY = "sos-ios-helper-token";

export function versionLess(a, b) {
  const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
  }
  return false;
}

function getToken() {
  try { return localStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; }
}
function setToken(t) {
  try { localStorage.setItem(TOKEN_KEY, t); } catch { /* private window */ }
}

let memToken = "";

export async function call(path, { method = "GET", body, timeout = 4000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  const headers = {};
  const tok = memToken || getToken();
  if (tok) headers["X-Helper-Token"] = tok;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  try {
    const res = await fetch(HELPER_URL + path, {
      method, headers, signal: ctl.signal, cache: "no-store",
      body: body !== undefined ? JSON.stringify(body) : undefined,
      // Chrome's Local Network Access: say up front this is loopback.
      targetAddressSpace: "loopback",
    });
    const doc = await res.json().catch(() => ({}));
    if (res.status === 401) {
      memToken = "";
      setToken("");
    }
    if (!res.ok) {
      const e = new Error(doc.error || `helper said ${res.status}`);
      e.status = res.status;
      e.code = doc.code;
      throw e;
    }
    return doc;
  } finally {
    clearTimeout(timer);
  }
}

async function ensureToken() {
  if (memToken || getToken()) return;
  const doc = await call("/ios/hello", { method: "POST", body: {} });
  memToken = doc.token;
  setToken(doc.token);
}

// Token-gated call that re-handshakes once if the helper was reinstalled.
export async function authed(path, opts) {
  await ensureToken();
  try {
    return await call(path, opts);
  } catch (e) {
    if (e.status !== 401) throw e;
    await ensureToken();
    return call(path, opts);
  }
}

/** null if no helper; else the /ios/status document plus `outdated`. */
export async function status() {
  try {
    const s = await call("/ios/status", { timeout: 15000 });
    s.outdated = versionLess(s.version, MIN_HELPER_VERSION);
    return s;
  } catch {
    return null;
  }
}

/** Fast "is anything listening" check (short timeout, no device work). */
export async function present() {
  try {
    await call("/health", { timeout: 1200 });
    return true;
  } catch {
    return false;
  }
}

export const pair = (udid) =>
  authed("/ios/pair", { method: "POST", body: { udid }, timeout: 60000 });

// Post-repair auto readings (helper 1.4.0+): identity, battery health, cycles,
// panic logs. Best-effort — the /devtest page falls back to manual if it 404s.
export const deviceTest = (udid) =>
  authed("/ios/devtest", { method: "POST", body: { udid }, timeout: 60000 });

export const quickScan = (udid, iocs) =>
  authed("/ios/scan/quick", {
    method: "POST", timeout: 180000,
    body: { udid, iocs: iocs && { families: iocs.families, app: iocs.app,
                                  profile: iocs.profile } },
  });

export const startDeep = (udid, password) =>
  authed("/ios/scan/deep", { method: "POST", body: { udid, password }, timeout: 30000 });

export const job = (id) => authed(`/ios/job/${id}`, { timeout: 10000 });
export const cancelJob = (id) =>
  authed(`/ios/job/${id}/cancel`, { method: "POST", body: {}, timeout: 10000 });

// ------------------------------------------------------------ WebUSB sighting
// Without the helper, the page can still notice an iPhone on USB (Apple's
// vendor id) and offer the download. It never opens the device: that would
// take it away from Apple's own driver.

export async function iphoneOnUsb() {
  if (!navigator.usb) return false;
  try {
    return (await navigator.usb.getDevices()).some((d) => d.vendorId === APPLE_VENDOR);
  } catch {
    return false;
  }
}

/** Needs a click: asks Chrome to show Apple devices so it remembers them. */
export async function lookForIphone() {
  if (!navigator.usb) return false;
  try {
    const d = await navigator.usb.requestDevice({ filters: [{ vendorId: APPLE_VENDOR }] });
    return !!d;
  } catch {
    return false;
  }
}

/** Token-gated GET returning the raw Response (for streaming exported files). */
export async function rawFetch(path, { signal } = {}) {
  await ensureToken();
  const go = () => fetch(HELPER_URL + path, {
    headers: { "X-Helper-Token": memToken || getToken() }, cache: "no-store", signal,
    targetAddressSpace: "loopback",
  });
  let res = await go();
  if (res.status === 401) {
    memToken = "";
    setToken("");
    await ensureToken();
    res = await go();
  }
  if (!res.ok) throw new Error(`helper said ${res.status}`);
  return res;
}
