// Reads zip files of any size without loading them into memory, and lays out APKs.

import { toDisk } from "./scratch.js";

const utf8 = new TextEncoder();
const LARGE = 64 * 1024 * 1024;
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});

export function crc32(bytes) {
  let crc = -1;
  for (const b of bytes) crc = CRC_TABLE[(crc ^ b) & 255] ^ (crc >>> 8);
  return ~crc >>> 0;
}

const viewOf = async (blob) => new DataView(await blob.arrayBuffer());

function decodeName(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** Returns the files in a zip as [{ name, method, encrypted, crc, compressedSize, size, offset, zip }]. */
export async function readZip(zip) {
  const tailStart = Math.max(0, zip.size - 65557);
  const tail = await viewOf(zip.slice(tailStart));
  let end = tail.byteLength - 22;
  while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error("not a zip file, or an incomplete download");

  let count = tail.getUint16(end + 10, true);
  let size = tail.getUint32(end + 12, true);
  let offset = tail.getUint32(end + 16, true);
  if (end >= 20 && tail.getUint32(end - 20, true) === 0x07064b50) {
    const at = Number(tail.getBigUint64(end - 12, true));
    const end64 = await viewOf(zip.slice(at, at + 56));
    if (end64.byteLength < 56 || end64.getUint32(0, true) !== 0x06064b50) throw new Error("the zip file is damaged");
    count = Number(end64.getBigUint64(32, true));
    size = Number(end64.getBigUint64(40, true));
    offset = Number(end64.getBigUint64(48, true));
  }

  const dir = await viewOf(zip.slice(offset, offset + size));
  const entries = [];
  for (let p = 0, i = 0; i < count; i++) {
    if (p + 46 > dir.byteLength || dir.getUint32(p, true) !== 0x02014b50) throw new Error("the zip file is damaged");
    const nameLength = dir.getUint16(p + 28, true);
    const extraLength = dir.getUint16(p + 30, true);
    const entry = {
      zip,
      name: decodeName(new Uint8Array(dir.buffer, p + 46, nameLength)).replaceAll("\\", "/"),
      method: dir.getUint16(p + 10, true),
      encrypted: (dir.getUint16(p + 8, true) & 1) === 1,
      crc: dir.getUint32(p + 16, true),
      compressedSize: dir.getUint32(p + 20, true),
      size: dir.getUint32(p + 24, true),
      offset: dir.getUint32(p + 42, true),
    };
    // Zip64 extra field: holds, in this order, whichever values did not fit above.
    for (let e = p + 46 + nameLength, stop = e + extraLength; e + 4 <= stop; e += 4 + dir.getUint16(e + 2, true)) {
      if (dir.getUint16(e, true) !== 1) continue;
      let v = e + 4;
      for (const key of ["size", "compressedSize", "offset"]) {
        if (entry[key] === 0xffffffff) {
          entry[key] = Number(dir.getBigUint64(v, true));
          v += 8;
        }
      }
    }
    if (!entry.name.endsWith("/")) entries.push(entry);
    p += 46 + nameLength + extraLength + dir.getUint16(p + 32, true);
  }
  return entries;
}

/** The entry's data exactly as stored in the zip, still compressed if it was. */
export async function rawData(entry) {
  const header = await viewOf(entry.zip.slice(entry.offset, entry.offset + 30));
  if (header.byteLength < 30 || header.getUint32(0, true) !== 0x04034b50) throw new Error("the zip file is damaged");
  const start = entry.offset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
  return entry.zip.slice(start, start + entry.compressedSize);
}

/** The entry's uncompressed data as a Blob. Large ones are unpacked to disk where possible. */
export async function readEntry(entry) {
  const raw = await rawData(entry);
  let blob = raw;
  if (entry.method === 8) {
    const unpack = () => raw.stream().pipeThrough(new DecompressionStream("deflate-raw"));
    blob = (entry.size > LARGE && (await toDisk(unpack()))) || (await new Response(unpack()).blob());
  } else if (entry.method !== 0) {
    throw new Error(`"${entry.name}" uses an unsupported zip compression; re-create the zip with normal compression`);
  }
  if (blob.size !== entry.size) throw new Error(`"${entry.name}" is damaged in the zip`);
  return blob;
}

export async function readBytes(entry) {
  return new Uint8Array(await (await readEntry(entry)).arrayBuffer());
}

/** Collects APK entries. Uncompressed data is aligned to 4 bytes, as Android requires. */
export class ApkWriter {
  parts = [];
  directory = [];
  names = new Set();
  size = 0;

  add(name, data, { method = 0, crc, size } = {}) {
    if (this.names.has(name)) return;
    this.names.add(name);
    const length = data.size ?? data.length;
    size ??= length;
    crc ??= crc32(data);

    const nameBytes = utf8.encode(name);
    let extra = 0;
    if (method === 0) {
      // Extra field 0xd935 is Android's own padding record; it is at least 6 bytes.
      extra = 6 + ((4 - ((this.size + 30 + nameBytes.length + 6) % 4)) % 4);
    }

    const fields = new DataView(new ArrayBuffer(26)); // shared by both kinds of header
    fields.setUint16(0, 20, true);
    fields.setUint16(2, 0x0800, true); // names are UTF-8
    fields.setUint16(4, method, true);
    fields.setUint16(8, 0x0021, true); // 1 January 1980
    fields.setUint32(10, crc, true);
    fields.setUint32(14, length, true);
    fields.setUint32(18, size, true);
    fields.setUint16(22, nameBytes.length, true);

    const local = new Uint8Array(30 + nameBytes.length + extra);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    local.set(new Uint8Array(fields.buffer), 4);
    local.set(nameBytes, 30);
    if (extra) {
      localView.setUint16(28, extra, true);
      localView.setUint16(30 + nameBytes.length, 0xd935, true);
      localView.setUint16(32 + nameBytes.length, extra - 4, true);
      localView.setUint16(34 + nameBytes.length, 4, true);
    }

    const central = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    central.set(new Uint8Array(fields.buffer), 6);
    centralView.setUint32(42, this.size, true);
    central.set(nameBytes, 46);

    this.directory.push(central);
    this.parts.push(local, data);
    this.size += local.length + length;
  }

  /** Returns the three sections that an APK signature covers. */
  finish() {
    const directory = new Blob(this.directory);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, this.directory.length, true);
    end.setUint16(10, this.directory.length, true);
    end.setUint32(12, directory.size, true);
    end.setUint32(16, this.size, true);
    return { entries: new Blob(this.parts), directory, end };
  }
}
