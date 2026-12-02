// Writing a readable copy into a folder the tech picks (a USB stick, an
// external drive, or a folder on the PC), with Chrome's File System Access API.

import { safeName } from "./formats.js";

export const canPickFolder = () => typeof window !== "undefined" && "showDirectoryPicker" in window;

export class FolderTarget {
  static async pick() {
    const root = await window.showDirectoryPicker({ id: "adbust-data", mode: "readwrite",
                                                    startIn: "desktop" });
    return new FolderTarget(root);
  }

  /** Everything goes into a new folder inside the picked one, e.g. "Jo's S21 2026-12-03". */
  async useTop(name) {
    this.top = await this.root.getDirectoryHandle(safeName(name, "Phone copy"), { create: true });
    this.dirs.clear();
  }

  constructor(root) {
    this.root = root;
    this.top = root;
    this.dirs = new Map();
  }

  get platform() { return "folder"; }
  get name() { return this.root.name; }
  get label() { return `Folder: ${this.root.name}/${this.top.name}`; }

  async dir(rel) {
    if (!rel) return this.top;
    if (this.dirs.has(rel)) return this.dirs.get(rel);
    let d = this.top;
    for (const part of rel.split("/").filter(Boolean)) {
      d = await d.getDirectoryHandle(safeName(part, "folder"), { create: true });
    }
    this.dirs.set(rel, d);
    return d;
  }

  /** Size of an existing file, or -1. */
  async sizeOf(rel) {
    const i = rel.lastIndexOf("/");
    try {
      const d = await this.dir(i > 0 ? rel.slice(0, i) : "");
      const f = await (await d.getFileHandle(safeName(rel.slice(i + 1)))).getFile();
      return f.size;
    } catch {
      return -1;
    }
  }

  /** `source`: string, Uint8Array, Blob, or async iterable of Uint8Array. */
  async write(rel, source) {
    const i = rel.lastIndexOf("/");
    const d = await this.dir(i > 0 ? rel.slice(0, i) : "");
    const fh = await d.getFileHandle(safeName(rel.slice(i + 1)), { create: true });
    const w = await fh.createWritable();
    try {
      if (typeof source === "string" || source instanceof Uint8Array || source instanceof Blob) {
        await w.write(source);
      } else {
        for await (const chunk of source) await w.write(chunk);
      }
      await w.close();
    } catch (e) {
      await w.abort().catch(() => {});
      if (e?.name === "QuotaExceededError") throw new Error("The drive is full.");
      throw e;
    }
  }
}
