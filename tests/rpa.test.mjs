import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { convert } from "../docs/js/convert.js";
import { GameError, openGame } from "../docs/js/game.js";
import { readArchive } from "../docs/js/rpa.js";
import { createIdentity } from "../docs/js/sign.js";
import { ApkWriter, crc32, readBytes, readZip } from "../docs/js/zip.js";

const bytes = (text) => Buffer.from(text);
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const str = (text) => Buffer.concat([bytes("X"), u32(Buffer.byteLength(text)), bytes(text)]);
// Offsets are masked with a 32-bit key, so they can need Python's long type.
const long = (n) => Buffer.concat([Buffer.from([0x8a, 5]), u32(n), Buffer.from([0])]);

/** Pickles { name: [[offset, length, prefix]] } the way Ren'Py's archiver does. */
function pickleIndex(index) {
  const out = [Buffer.from([0x80, 2]), bytes("}(")];
  for (const [name, [offset, length, prefix]] of Object.entries(index)) {
    out.push(str(name), bytes("]"), long(offset), long(length));
    if (prefix === undefined) out.push(Buffer.from([0x86]));
    else out.push(Buffer.from([0x43, prefix.length]), bytes(prefix), Buffer.from([0x87]));
    out.push(bytes("a"));
  }
  return deflateSync(Buffer.concat([...out, bytes("u.")]));
}

function archive(files, version = 3) {
  const key = version === 3 ? 0xdeadbeef : 0;
  const index = {};
  const data = [];
  let at = version === 3 ? 40 : 25;
  for (const [name, text] of Object.entries(files)) {
    // In version 3 the first bytes of a file may be kept in the index.
    const prefix = version === 3 ? text.slice(0, name.includes("prefix") ? 2 : 0) : undefined;
    const rest = bytes(text.slice(prefix?.length ?? 0));
    index[name] = [(at ^ key) >>> 0, (rest.length ^ key) >>> 0, prefix];
    data.push(rest);
    at += rest.length;
  }
  const offset = at.toString(16).padStart(16, "0");
  const header = version === 3 ? `RPA-3.0 ${offset} deadbeef\n`.padEnd(40, "-") : `RPA-2.0 ${offset}\n`;
  return Buffer.concat([bytes(header), ...data, pickleIndex(index)]);
}

function zip(files, name = "game-1.0-pc.zip") {
  const writer = new ApkWriter();
  for (const [path, data] of Object.entries(files)) writer.add(path, new Uint8Array(bytes(data)));
  const { entries, directory, end } = writer.finish();
  return new File([entries, directory, end], name);
}

async function gameFilesAfterConverting(files, layout) {
  const { blob } = await convert({
    layout,
    shell: zip({ "classes.dex": "x" }),
    game: await openGame(zip(files)),
    identity: await createIdentity(),
    options: { title: "Game", version: "1.0" },
  });
  const found = {};
  for (const e of await readZip(blob)) {
    if (!e.name.startsWith("assets/")) continue;
    const data = await readBytes(e);
    assert.equal(e.crc, crc32(data));
    assert.equal(e.method, 0, "Ren'Py reads assets in place, so they must not be compressed");
    found[e.name.split("/").slice(2).map((p) => p.slice(2)).join("/")] = bytes(data).toString();
  }
  return found;
}

for (const version of [2, 3]) {
  test(`reads RPA-${version}.0 archives`, async () => {
    const files = { "script.rpyc": "code", "images/prefix 日本.png": "picture", "empty.txt": "" };
    const found = await readArchive(new Blob([archive(files, version)]));
    assert.deepEqual(Object.fromEntries(await Promise.all(found.map(async (f) => [f.name, await f.data.text()]))), files);
  });
}

test("reads the oldest format, which has a separate index", async () => {
  const [file] = await readArchive(new Blob(["..hello.."]), new Blob([pickleIndex({ a: [2, 5] })]));
  assert.equal(await file.data.text(), "hello");
});

test("leaves formats Ren'Py doesn't read, and rejects damaged archives", async () => {
  assert.equal(await readArchive(new Blob(["ZiX-12B something"])), null);
  const whole = archive({ a: "12345" });
  await assert.rejects(readArchive(new Blob([whole.subarray(0, whole.length - 20)])));
});

test("unpacks archives into the APK, because Ren'Py can't open them there", async () => {
  const found = await gameFilesAfterConverting({
    "game/a.rpa": archive({ "script.rpyc": "from a", "script.rpy": "source", "only_a.png": "a", "shared.png": "a" }),
    "game/b.rpa": archive({ "shared.png": "b", "loose.png": "b", "script_version.txt": "(8, 2, 1)" }, 2),
    "game/loose.png": "loose",
    "renpy/vc_version.py": "version = '8.2.1.24030407'",
  });
  assert.deepEqual(found, {
    "script.rpyc": "from a", "only_a.png": "a", "shared.png": "b", "loose.png": "loose", "script_version.txt": "(8, 2, 1)",
  });
});

test("says so when the scripts are in an unknown archive format", async () => {
  await assert.rejects(gameFilesAfterConverting({ "game/a.rpa": "ZiX-12B something" }), GameError);
});

test("adds the script that keeps the PC layout, only when asked", async () => {
  const files = { "game/script.rpyc": "x" };
  assert.deepEqual(await gameFilesAfterConverting(files), { "script.rpyc": "x" });
  assert.deepEqual(await gameFilesAfterConverting(files, new Uint8Array(bytes("layout"))), { "script.rpyc": "x", "renpy2apk_layout.rpyc": "layout" });
});
