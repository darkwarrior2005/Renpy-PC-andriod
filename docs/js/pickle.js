// Reads Python pickles into plain data without running anything, and changes values in them.
//
// Every value in a container is a slot, { node, end }. `end` is the offset just after the bytes
// that produced the value, which is where a replacement is inserted. The original bytes stay in
// the file, so anything else that refers to the old value still finds it.

const utf8 = new TextEncoder();
const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const loose = new TextDecoder("utf-8", { ignoreBOM: true });

const NONE = { type: "none" };
const TRUE = { type: "bool", value: true };
const FALSE = { type: "bool", value: false };

const int = (value) => ({ type: "int", value: typeof value === "bigint" && Number.isSafeInteger(Number(value)) ? Number(value) : value });

function longFrom(bytes) {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]);
  return int(bytes.length ? BigInt.asIntN(bytes.length * 8, value) : 0n);
}

/** Text from Python 2 has no encoding. It stays editable only when it is valid UTF-8. */
function oldString(bytes) {
  try {
    return { type: "str", value: strict.decode(bytes), old: true };
  } catch {
    return { type: "bytes", value: bytes };
  }
}

/** Returns { root, frames }, where frames are the offsets of protocol 4 frame headers. */
export function parsePickle(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const memo = new Map();
  const marks = [];
  const frames = [];
  let stack = [];
  let p = 0;

  const take = (n) => {
    if (n > bytes.length - p) throw new Error("the save file is cut short");
    p += n;
    return bytes.subarray(p - n, p);
  };
  const u8 = () => take(1)[0];
  const u16 = () => (take(2), view.getUint16(p - 2, true));
  const u32 = () => (take(4), view.getUint32(p - 4, true));
  const u64 = () => (take(8), Number(view.getBigUint64(p - 8, true)));
  const line = () => {
    const end = bytes.indexOf(10, p);
    if (end < 0) throw new Error("the save file is cut short");
    const text = loose.decode(bytes.subarray(p, end));
    p = end + 1;
    return text;
  };

  const push = (node) => stack.push({ node, end: p });
  const pop = () => {
    if (!stack.length) throw new Error("the save file is damaged");
    return stack.pop();
  };
  const top = () => {
    if (!stack.length) throw new Error("the save file is damaged");
    return stack[stack.length - 1];
  };
  const popMark = () => {
    if (!marks.length) throw new Error("the save file is damaged");
    const items = stack;
    stack = marks.pop();
    return items;
  };
  const remember = (index) => {
    memo.set(index, top().node);
    top().end = p;
  };
  const recall = (index) => {
    if (!memo.has(index)) throw new Error("the save file is damaged");
    push(memo.get(index));
  };
  const setItems = (slots) => {
    const { entries } = top().node;
    for (let i = 0; i + 1 < slots.length; i += 2) entries.push({ key: slots[i].node, slot: slots[i + 1] });
  };
  const container = (type, items = []) => ({ type, items, entries: [] });
  const object = (cls, args) => push({ ...container("object"), cls: cls.name ?? "?", args, state: null });

  for (;;) {
    const at = p;
    const op = u8();
    switch (op) {
      case 0x80: u8(); break; // PROTO
      case 0x95: u64(); frames.push(at); break; // FRAME
      case 0x2e: return { root: pop().node, frames }; // STOP

      case 0x28: marks.push(stack); stack = []; break; // MARK
      case 0x30: if (stack.length) stack.pop(); else popMark(); break; // POP
      case 0x31: popMark(); break; // POP_MARK
      case 0x32: push(top().node); break; // DUP

      case 0x4e: push(NONE); break;
      case 0x88: push(TRUE); break;
      case 0x89: push(FALSE); break;
      case 0x4a: take(4); push(int(view.getInt32(p - 4, true))); break; // BININT
      case 0x4b: push(int(u8())); break; // BININT1
      case 0x4d: push(int(u16())); break; // BININT2
      case 0x8a: push(longFrom(take(u8()))); break; // LONG1
      case 0x8b: push(longFrom(take(u32()))); break; // LONG4
      case 0x47: take(8); push({ type: "float", value: view.getFloat64(p - 8) }); break; // BINFLOAT

      case 0x58: push({ type: "str", value: loose.decode(take(u32())) }); break; // BINUNICODE
      case 0x8c: push({ type: "str", value: loose.decode(take(u8())) }); break; // SHORT_BINUNICODE
      case 0x8d: push({ type: "str", value: loose.decode(take(u64())) }); break; // BINUNICODE8
      case 0x54: push(oldString(take(u32()))); break; // BINSTRING
      case 0x55: push(oldString(take(u8()))); break; // SHORT_BINSTRING
      case 0x42: push({ type: "bytes", value: take(u32()) }); break; // BINBYTES
      case 0x43: push({ type: "bytes", value: take(u8()) }); break; // SHORT_BINBYTES
      case 0x8e: case 0x96: push({ type: "bytes", value: take(u64()) }); break; // BINBYTES8, BYTEARRAY8

      case 0x5d: push(container("list")); break;
      case 0x7d: push(container("dict")); break;
      case 0x8f: push(container("set")); break;
      case 0x29: push(container("tuple")); break;
      case 0x85: push(container("tuple", stack.splice(-1))); break;
      case 0x86: push(container("tuple", stack.splice(-2))); break;
      case 0x87: push(container("tuple", stack.splice(-3))); break;
      case 0x74: { const items = popMark(); push(container("tuple", items)); break; }
      case 0x6c: { const items = popMark(); push(container("list", items)); break; }
      case 0x64: { const items = popMark(); push(container("dict")); setItems(items); break; }
      case 0x91: { const items = popMark(); push(container("set", items)); break; } // FROZENSET
      case 0x61: { const item = pop(); top().node.items.push(item); break; } // APPEND
      case 0x65: case 0x90: { const items = popMark(); for (const item of items) top().node.items.push(item); break; } // APPENDS, ADDITEMS
      case 0x73: { const value = pop(); const key = pop(); setItems([key, value]); break; } // SETITEM
      case 0x75: { const items = popMark(); setItems(items); break; } // SETITEMS

      case 0x63: { const module = line(); push({ type: "global", name: `${module}.${line()}` }); break; } // GLOBAL
      case 0x93: { const name = pop().node; const module = pop().node; push({ type: "global", name: `${module.value}.${name.value}` }); break; } // STACK_GLOBAL
      case 0x52: case 0x81: { const args = pop().node; object(pop().node, args); break; } // REDUCE, NEWOBJ
      case 0x92: { pop(); const args = pop().node; object(pop().node, args); break; } // NEWOBJ_EX
      case 0x62: { const state = pop().node; top().node.state = state; break; } // BUILD

      case 0x71: remember(u8()); break; // BINPUT
      case 0x72: remember(u32()); break; // LONG_BINPUT
      case 0x94: remember(memo.size); break; // MEMOIZE
      case 0x68: recall(u8()); break; // BINGET
      case 0x6a: recall(u32()); break; // LONG_BINGET

      default: throw new Error(`this save uses a format the page can't read (0x${op.toString(16)})`);
    }
  }
}

/** Pickle bytes for a value that replaces `node`, keeping its type. */
function encode({ type, old }, value) {
  if (type === "bool") return Uint8Array.of(value ? 0x88 : 0x89);
  if (type === "float") {
    const out = new DataView(new ArrayBuffer(9));
    out.setUint8(0, 0x47);
    out.setFloat64(1, value);
    return new Uint8Array(out.buffer);
  }
  if (type === "int") {
    let rest = BigInt(value);
    if (BigInt.asIntN(32, rest) === rest) {
      const out = new DataView(new ArrayBuffer(5));
      out.setUint8(0, 0x4a);
      out.setInt32(1, Number(rest), true);
      return new Uint8Array(out.buffer);
    }
    const digits = [];
    for (;;) {
      digits.push(Number(rest & 255n));
      const negative = rest < 0n;
      rest >>= 8n;
      if (rest === (negative ? -1n : 0n) && digits.at(-1) >> 7 === (negative ? 1 : 0)) break;
    }
    if (digits.length > 255) throw new Error("that number is too long");
    return Uint8Array.of(0x8a, digits.length, ...digits);
  }
  const text = utf8.encode(value);
  const ascii = text.every((b) => b < 128);
  const out = new Uint8Array(5 + text.length);
  out[0] = old && ascii ? 0x54 : 0x58; // Python 2 code may expect a byte string back
  new DataView(out.buffer).setUint32(1, text.length, true);
  out.set(text, 5);
  return out;
}

/** Returns the pickle with new values. `edits` is a Map from slot to value. */
export function patchPickle(bytes, { frames }, edits) {
  // Frame headers hold lengths that would now be wrong. They are optional, so drop them.
  const changes = new Map(frames.map((at) => [at, { skip: 9 }]));
  for (const [slot, value] of edits) {
    const insert = encode(slot.node, value);
    const before = changes.get(slot.end);
    changes.set(slot.end, { skip: before?.skip ?? 0, insert: [Uint8Array.of(0x30), insert] }); // POP the old value
  }
  const parts = [];
  let from = 0;
  for (const [at, { skip, insert = [] }] of [...changes].sort((a, b) => a[0] - b[0])) {
    parts.push(bytes.subarray(from, at), ...insert);
    from = at + skip;
  }
  parts.push(bytes.subarray(from));
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}
