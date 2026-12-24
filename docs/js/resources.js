// Edits Android's compiled manifest and resource table, so that one prebuilt
// shell APK can take on any game's name, package and version.

const STRING_POOL = 0x0001;
const RESOURCE_MAP = 0x0180;
const START_ELEMENT = 0x0102;
const PACKAGE = 0x0200;
const UTF8_FLAG = 0x100;

// Attribute numbers from android.R.attr.
const SCREEN_ORIENTATION = 0x0101001e;
const VERSION_CODE = 0x0101021b;

export const LANDSCAPE = 6; // sensorLandscape
export const PORTRAIT = 1;
export const ANY_ORIENTATION = 4; // sensor

const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function concat(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** Rewrites every string in a string pool chunk with `edit`. */
function editPool(pool, edit) {
  const v = view(pool);
  const headerSize = v.getUint16(2, true);
  const count = v.getUint32(8, true);
  const styles = v.getUint32(12, true);
  const isUtf8 = (v.getUint32(16, true) & UTF8_FLAG) !== 0;
  const stringsStart = v.getUint32(20, true);
  const stylesStart = v.getUint32(24, true);

  const data = [];
  const offsets = [];
  let size = 0;
  for (let i = 0; i < count; i++) {
    let p = stringsStart + v.getUint32(headerSize + i * 4, true);
    let text;
    if (isUtf8) {
      p += v.getUint8(p) & 0x80 ? 2 : 1; // length in UTF-16 units, not needed
      let length = v.getUint8(p++);
      if (length & 0x80) length = ((length & 0x7f) << 8) | v.getUint8(p++);
      text = new TextDecoder().decode(pool.subarray(p, p + length));
    } else {
      let length = v.getUint16(p, true);
      p += 2;
      if (length & 0x8000) {
        length = ((length & 0x7fff) << 16) | v.getUint16(p, true);
        p += 2;
      }
      text = new TextDecoder("utf-16le").decode(pool.subarray(p, p + length * 2));
    }

    const encoded = isUtf8 ? encodeUtf8(edit(text)) : encodeUtf16(edit(text));
    offsets.push(size);
    data.push(encoded);
    size += encoded.length;
  }
  const padding = (4 - (size % 4)) % 4;
  data.push(new Uint8Array(padding));
  size += padding;

  const styleData = styles ? pool.slice(stylesStart) : new Uint8Array(0);
  const head = pool.slice(0, headerSize + (count + styles) * 4);
  const h = view(head);
  offsets.forEach((offset, i) => h.setUint32(headerSize + i * 4, offset, true));
  h.setUint32(16, h.getUint32(16, true) & ~1, true); // edited strings are no longer sorted
  h.setUint32(20, head.length, true);
  h.setUint32(24, styles ? head.length + size : 0, true);
  h.setUint32(4, head.length + size + styleData.length, true);
  return concat([head, ...data, styleData]);
}

function encodeUtf8(text) {
  const bytes = new TextEncoder().encode(text);
  const length = (n) => (n > 0x7f ? [(n >> 8) | 0x80, n & 0xff] : [n]);
  return Uint8Array.from([...length(text.length), ...length(bytes.length), ...bytes, 0]);
}

function encodeUtf16(text) {
  const out = new DataView(new ArrayBuffer(text.length * 2 + 4));
  out.setUint16(0, text.length, true);
  for (let i = 0; i < text.length; i++) out.setUint16(2 + i * 2, text.charCodeAt(i), true);
  return new Uint8Array(out.buffer);
}

/** Splits a compiled file into its header and its top-level chunks. */
function split(bytes) {
  const v = view(bytes);
  const headerSize = v.getUint16(2, true);
  const chunks = [];
  for (let p = headerSize; p + 8 <= bytes.length; p += v.getUint32(p + 4, true)) {
    if (v.getUint32(p + 4, true) < 8) throw new Error("the app shell is damaged");
    chunks.push(bytes.slice(p, p + v.getUint32(p + 4, true)));
  }
  return { header: bytes.slice(0, headerSize), chunks };
}

function join(header, chunks) {
  const out = concat([header, ...chunks]);
  view(out).setUint32(4, out.length, true);
  return out;
}

const typeOf = (chunk) => view(chunk).getUint16(0, true);

export function editManifest(bytes, { edit, orientation, versionCode }) {
  const { header, chunks } = split(bytes);
  const map = view(chunks.find((c) => typeOf(c) === RESOURCE_MAP));
  const values = new Map([[SCREEN_ORIENTATION, orientation], [VERSION_CODE, versionCode]]);

  for (const chunk of chunks.filter((c) => typeOf(c) === START_ELEMENT)) {
    const v = view(chunk);
    const first = 16 + v.getUint16(24, true);
    const stride = v.getUint16(26, true);
    for (let i = 0; i < v.getUint16(28, true); i++) {
      const at = first + i * stride;
      const nameIndex = v.getUint32(at + 4, true);
      const id = 8 + nameIndex * 4 < map.byteLength ? map.getUint32(8 + nameIndex * 4, true) : 0;
      if (values.has(id)) v.setUint32(at + 16, values.get(id), true);
    }
  }
  return join(header, chunks.map((c) => (typeOf(c) === STRING_POOL ? editPool(c, edit) : c)));
}

export function editResourceTable(bytes, { edit, packageName }) {
  const { header, chunks } = split(bytes);
  if (packageName.length > 127) throw new Error("the package name is too long");
  for (const chunk of chunks.filter((c) => typeOf(c) === PACKAGE)) {
    // The engine looks its resources up by package name, so this has to match.
    chunk.fill(0, 12, 12 + 256);
    for (let i = 0; i < packageName.length; i++) view(chunk).setUint16(12 + i * 2, packageName.charCodeAt(i), true);
  }
  return join(header, chunks.map((c) => (typeOf(c) === STRING_POOL ? editPool(c, edit) : c)));
}
