// iPhones, through the SOS iOS Helper (data transfer needs helper 1.1.0+).

import {
  authed, call, DOWNLOAD_URL, pair, rawFetch, versionLess,
} from "../threat/ios.js";

export const MIN_DATA_HELPER = "1.1.0";
export const THUMBS_HELPER = "1.2.0";        // photo previews in the picker
export { versionLess };
export { DOWNLOAD_URL, pair };

/** {version, devices:[{udid,name,model,ios,state,message}], outdated} or null. */
export async function helperDevices() {
  let health;
  try {
    health = await call("/health", { timeout: 1500 });
  } catch {
    return null;
  }
  if (versionLess(health.version, MIN_DATA_HELPER)) {
    return { version: health.version, devices: [], outdated: true };
  }
  try {
    const d = await authed("/ios/devices", { timeout: 30000 });
    return { ...d, outdated: false };
  } catch (e) {
    return { version: health.version, devices: [], outdated: false, error: e.message };
  }
}

export const startExport = (udid, what, password) =>
  authed("/data/export", { method: "POST", body: { udid, what, password }, timeout: 30000 });
export const startClone = (from, to, password) =>
  authed("/data/clone", { method: "POST", body: { from, to, password }, timeout: 30000 });
export const getJob = (id) => authed(`/ios/job/${id}`, { timeout: 30000 });
export const cancelJob = (id) =>
  authed(`/ios/job/${id}/cancel`, { method: "POST", body: {}, timeout: 10000 });
export const finishExport = (id) =>
  authed(`/data/job/${id}/done`, { method: "POST", body: {}, timeout: 10000 }).catch(() => {});

/** Poll a helper job until it stops running. `onTick(job)` sees each update. */
export async function waitJob(id, onTick, { every = 1500, signal } = {}) {
  for (;;) {
    if (signal?.aborted) throw new Error("cancelled");
    let j;
    try {
      j = await getJob(id);
    } catch (e) {
      // The helper may be busy writing a big backup; keep trying a while.
      await new Promise((r) => setTimeout(r, every * 2));
      continue;
    }
    onTick?.(j);
    if (j.state !== "running") return j;
    await new Promise((r) => setTimeout(r, every));
  }
}

/**
 * One exported file as an async iterable of Uint8Array chunks.
 * `jpg` asks the helper to turn a HEIC photo into JPEG first.
 */
export async function* exportedFile(jobId, i, { jpg = false } = {}) {
  const res = await rawFetch(`/data/job/${jobId}/file/${i}${jpg ? "?jpg=1" : ""}`);
  const r = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await r.read();
      if (done) return;
      yield value;
    }
  } finally {
    r.releaseLock?.();
  }
}

/** A small JPEG preview of an exported photo, as a Blob. */
export async function thumbnail(jobId, i) {
  return (await rawFetch(`/data/job/${jobId}/file/${i}?thumb=1`)).blob();
}

/** Whole exported file (small things: message attachments). */
export async function exportedBytes(jobId, i, opts) {
  const parts = [];
  for await (const c of exportedFile(jobId, i, opts)) parts.push(c);
  return new Blob(parts);
}

export const MODEL_NAMES = {
  "iPhone10,1": "iPhone 8", "iPhone10,4": "iPhone 8", "iPhone10,2": "iPhone 8 Plus",
  "iPhone10,5": "iPhone 8 Plus", "iPhone10,3": "iPhone X", "iPhone10,6": "iPhone X",
  "iPhone11,2": "iPhone XS", "iPhone11,6": "iPhone XS Max", "iPhone11,8": "iPhone XR",
  "iPhone12,1": "iPhone 11", "iPhone12,3": "iPhone 11 Pro", "iPhone12,5": "iPhone 11 Pro Max",
  "iPhone12,8": "iPhone SE (2nd gen)", "iPhone13,1": "iPhone 12 mini", "iPhone13,2": "iPhone 12",
  "iPhone13,3": "iPhone 12 Pro", "iPhone13,4": "iPhone 12 Pro Max",
  "iPhone14,4": "iPhone 13 mini", "iPhone14,5": "iPhone 13", "iPhone14,2": "iPhone 13 Pro",
  "iPhone14,3": "iPhone 13 Pro Max", "iPhone14,6": "iPhone SE (3rd gen)",
  "iPhone14,7": "iPhone 14", "iPhone14,8": "iPhone 14 Plus", "iPhone15,2": "iPhone 14 Pro",
  "iPhone15,3": "iPhone 14 Pro Max", "iPhone15,4": "iPhone 15", "iPhone15,5": "iPhone 15 Plus",
  "iPhone16,1": "iPhone 15 Pro", "iPhone16,2": "iPhone 15 Pro Max",
  "iPhone17,3": "iPhone 16", "iPhone17,4": "iPhone 16 Plus", "iPhone17,1": "iPhone 16 Pro",
  "iPhone17,2": "iPhone 16 Pro Max", "iPhone17,5": "iPhone 16e",
};
export const modelName = (t) => MODEL_NAMES[t] || t || "iPhone";
