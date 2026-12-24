// Finds a Ren'Py game inside a PC zip and reads what the APK needs from it.

import { readBytes, readZip } from "./zip.js";

const GAME_FILE = /\.(rpa|rpyc|rpy|rpymc)$/i;
// What Ren'Py's own Android packager leaves out, plus the previous player's saves.
const UNWANTED = /(~|\.bak|\.rpy|\.rpym|\.swp|\.pyx|\.pxd)$|(^|\/)\.|^saves\//i;
export const isUnwanted = (name) => UNWANTED.test(name) || name.split("/").includes("..");

/** An error whose message is meant for the person converting the game. */
export class GameError extends Error {}

const ascii = (bytes) => new TextDecoder("latin1").decode(bytes);

export async function openGame(file) {
  let entries;
  try {
    entries = await readZip(file);
  } catch (e) {
    throw new GameError(`${file.name} can't be opened: ${e.message}. A .rar or .7z has to be re-packed as .zip first.`);
  }
  const root = findRoot(entries);
  const inRoot = entries.filter((e) => e.name.startsWith(root));
  const files = new Map(inRoot.map((e) => [e.name.slice(root.length), e]));

  if (inRoot.some((e) => e.encrypted)) {
    throw new GameError("This zip is password protected. Extract it and zip it again without a password.");
  }

  const gameFiles = [];
  const uncompiled = [];
  for (const [path, entry] of files) {
    if (!path.startsWith("game/")) continue;
    const name = path.slice(5);
    if (/\.rpy$/i.test(name) && !files.has(`${path}c`)) uncompiled.push(name);
    if (!isUnwanted(name)) gameFiles.push({ name, entry });
  }
  if (!gameFiles.some((f) => /\.(rpa|rpyc)$/i.test(f.name))) {
    throw new GameError("This zip holds only the game's source code. Use the PC version that players download.");
  }

  const version = await findVersion(files);
  return {
    files: gameFiles,
    size: gameFiles.reduce((n, f) => n + f.entry.size, 0),
    uncompiled,
    windowsOnly: gameFiles.filter((f) => /\.(pyd|dll)$/i.test(f.name)).map((f) => f.name),
    renpyVersion: version,
    engine: version ? (version[0] >= 8 ? 8 : 7) : usesPython3(files) ?? null,
    title: findTitle(files, root, file.name),
    version: /-(\d+(?:\.\d+)*)[^/]*(?:\/|\.zip$)/i.exec(root || file.name)?.[1] ?? "1.0",
    icon: await findIcon(files),
  };
}

function findRoot(entries) {
  const roots = new Set();
  for (const { name } of entries) {
    const parts = name.split("/");
    const at = parts.slice(0, -1).indexOf("game");
    if (at >= 0 && GAME_FILE.test(name)) roots.add(parts.slice(0, at).map((p) => `${p}/`).join(""));
  }
  if (!roots.size) {
    const inner = entries.find((e) => /\.(zip|rar|7z)$/i.test(e.name));
    throw new GameError(
      "No Ren'Py game was found in this zip." +
        (inner ? ` It contains another archive, ${inner.name}. Extract that one and use it instead.` : ""),
    );
  }
  // Prefer the folder that also holds the engine, then the outermost one.
  const rank = (root) => (entries.some((e) => e.name.startsWith(`${root}renpy/`)) ? 0 : 1000) + root.split("/").length;
  return [...roots].sort((a, b) => rank(a) - rank(b))[0];
}

/** 8 or 7 from the bundled Python runtime, or undefined when there is none. */
function usesPython3(files) {
  const libs = [...files.keys()].filter((p) => p.startsWith("lib/"));
  if (libs.length) return libs.some((p) => /^lib\/(py3-|python3)/.test(p)) ? 8 : 7;
}

async function findVersion(files) {
  const read = async (path) => (files.has(path) ? ascii(await readBytes(files.get(path))) : "");
  let found = [];
  for (const path of files.keys()) {
    if (/^renpy\/(__pycache__\/)?vc_version\.[^/]*$/.test(path)) {
      found.push(...(await read(path)).matchAll(/(\d+)\.(\d+)\.(\d+)\.\d{4,}/g));
    }
  }
  // Up to 8.0, this file can name both a Ren'Py 7 and a Ren'Py 8 version.
  if (!found.length) {
    found = [...(await read("renpy/__init__.py")).matchAll(/version_tuple\s*=\s*\((\d+),\s*(\d+),\s*(\d+)/g)];
  }
  if (!found.length) found = [...(await read("game/script_version.txt")).matchAll(/\((\d+),\s*(\d+),\s*(\d+)/g)];

  const versions = found.map((m) => m.slice(1, 4).map(Number));
  const engine = usesPython3(files);
  return versions.find((v) => !engine || v[0] >= 8 === (engine === 8)) ?? versions[0] ?? null;
}

function findTitle(files, root, zipName) {
  const launcher = [...files.keys()].find((p) => /^[^/]+\.exe$/i.test(p)) ??
    [...files.keys()].find((p) => /^[^/]+\.(py|sh)$/i.test(p));
  const name = (launcher ?? (root.split("/").at(-2) || zipName)).replace(/\.(exe|py|sh|zip)$/i, "");
  return name.replace(/-32$/, "").replace(/-\d[\w.]*(-(pc|win|market|all))?$/i, "").replaceAll("_", " ").trim() || "Game";
}

async function findIcon(files) {
  const loose = files.get("game/gui/window_icon.png") ?? files.get("android-icon_foreground.png");
  if (loose) return new Blob([await readBytes(loose)], { type: "image/png" });
  const exe = [...files].find(([p, e]) => /^[^/]+\.exe$/i.test(p) && e.size < 64 * 1024 * 1024)?.[1];
  if (!exe) return null;
  try {
    return iconFromExe(await readBytes(exe));
  } catch {
    return null; // an unusual .exe; the person can still choose a picture
  }
}

/** Takes the largest icon out of a Windows program, as an .ico Blob. */
export function iconFromExe(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pe = v.getUint32(0x3c, true);
  if (v.getUint32(pe, true) !== 0x4550) return null;
  const optional = pe + 24;
  const directories = optional + (v.getUint16(optional, true) === 0x20b ? 112 : 96);
  const resourcesAt = v.getUint32(directories + 16, true);
  const sections = optional + v.getUint16(pe + 20, true);

  const fileOffset = (address) => {
    for (let i = 0; i < v.getUint16(pe + 6, true); i++) {
      const s = sections + i * 40;
      const start = v.getUint32(s + 12, true);
      if (address >= start && address < start + v.getUint32(s + 16, true)) {
        return address - start + v.getUint32(s + 20, true);
      }
    }
    throw new RangeError("address outside the file");
  };
  const base = fileOffset(resourcesAt);

  const children = (at) => {
    const count = v.getUint16(at + 12, true) + v.getUint16(at + 14, true);
    return Array.from({ length: count }, (_, i) => ({
      id: v.getUint32(at + 16 + i * 8, true),
      at: base + (v.getUint32(at + 20 + i * 8, true) & 0x7fffffff),
    }));
  };
  const resource = (type, id) => {
    const kind = children(base).find((c) => c.id === type);
    const item = kind && children(kind.at).find((c) => id === undefined || c.id === id);
    if (!item) return null;
    const leaf = children(item.at)[0].at; // first language
    const start = fileOffset(v.getUint32(leaf, true));
    return bytes.subarray(start, start + v.getUint32(leaf + 4, true));
  };

  const group = resource(14);
  if (!group) return null;
  const g = new DataView(group.buffer, group.byteOffset, group.byteLength);
  let best = null;
  for (let i = 0; i < g.getUint16(4, true); i++) {
    const at = 6 + i * 14;
    const score = (g.getUint8(at) || 256) * 100 + g.getUint16(at + 6, true); // size, then colour depth
    if (!best || score > best.score) best = { score, at };
  }
  const image = best && resource(3, g.getUint16(best.at + 12, true));
  if (!image) return null;

  const ico = new DataView(new ArrayBuffer(22));
  ico.setUint16(2, 1, true);
  ico.setUint16(4, 1, true);
  new Uint8Array(ico.buffer).set(group.subarray(best.at, best.at + 8), 6);
  ico.setUint32(14, image.length, true);
  ico.setUint32(18, 22, true);
  return new Blob([ico, image], { type: "image/x-icon" });
}
