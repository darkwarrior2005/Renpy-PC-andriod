import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { openAsBlob } from "node:fs";
import { test } from "node:test";
import { GameError, openGame } from "../docs/js/game.js";
import { packageNameFor } from "../docs/js/convert.js";
import { ApkWriter, crc32, readBytes, readZip } from "../docs/js/zip.js";

const bytes = (text) => new TextEncoder().encode(text);

/** Builds a zip File from { path: text }. */
function zip(files, name = "sample.zip") {
  const writer = new ApkWriter();
  for (const [path, text] of Object.entries(files)) writer.add(path, bytes(text));
  const { entries, directory, end } = writer.finish();
  return new File([entries, directory, end], name);
}

test("crc32 matches the standard check value", () => assert.equal(crc32(bytes("123456789")), 0xcbf43926));

test("written zips can be read back, with data aligned to 4 bytes", async () => {
  const entries = await readZip(zip({ a: "1", "dir/日本.txt": "two" }));
  assert.deepEqual(entries.map((e) => e.name), ["a", "dir/日本.txt"]);
  assert.equal(new TextDecoder().decode(await readBytes(entries[1])), "two");
  for (const e of entries) {
    const header = new DataView(await e.zip.slice(e.offset, e.offset + 30).arrayBuffer());
    assert.equal((e.offset + 30 + header.getUint16(26, true) + header.getUint16(28, true)) % 4, 0);
  }
});

test("finds a Ren'Py 8 game inside an outer folder", async () => {
  const game = await openGame(zip({
    "My_Game-1.2-pc/My_Game.exe": "", "My_Game-1.2-pc/game/script.rpyc": "x", "My_Game-1.2-pc/game/script.rpy": "x",
    "My_Game-1.2-pc/game/saves/1.save": "", "My_Game-1.2-pc/lib/py3-windows-x86_64/a": "",
    "My_Game-1.2-pc/renpy/vc_version.py": "version = '8.2.3.24061702'",
  }));
  assert.deepEqual([game.title, game.version, game.engine, game.renpyVersion], ["My Game", "1.2", 8, [8, 2, 3]]);
  assert.deepEqual(game.files.map((f) => f.name), ["script.rpyc"]);
  assert.deepEqual(game.uncompiled, []);
});

test("a version file naming two versions follows the bundled Python", async () => {
  const init = "version_tuple = (7, 4, 11, vc_version)\nversion_tuple = (8, 0, 0, vc_version)";
  const files = { "game/a.rpa": "", "renpy/__init__.py": init };
  assert.deepEqual((await openGame(zip({ ...files, "lib/py2-windows-x86_64/a": "" }))).renpyVersion, [7, 4, 11]);
  assert.deepEqual((await openGame(zip({ ...files, "lib/py3-windows-x86_64/a": "" }))).renpyVersion, [8, 0, 0]);
});

test("old and unknown games", async () => {
  assert.equal((await openGame(zip({ "g/game/a.rpa": "", "g/lib/windows-i686/a": "" }))).engine, 7);
  assert.equal((await openGame(zip({ "game/a.rpa": "" }))).engine, null);
});

test("explains zips that cannot be converted", async () => {
  await assert.rejects(openGame(zip({ "readme.txt": "", "in.zip": "" })), /another archive, in\.zip/);
  await assert.rejects(openGame(zip({ "game/script.rpy": "" })), /source code/);
  await assert.rejects(openGame(new File(["nope"], "x.rar")), GameError);
});

test("package names are valid and stable", async () => {
  assert.equal(await packageNameFor("My Game!"), "com.renpy2apk.vn_mygame");
  assert.match(await packageNameFor("日本語"), /^com\.renpy2apk\.vn_[0-9a-f]{12}$/);
});

for (const [engine, version] of [[8, [8, 6, 2]], [7, [7, 8, 7]]]) {
  const path = new URL(`../toolchain/samples/${engine}/the_question-7.0-pc.zip`, import.meta.url);
  test(`reads a real Ren'Py ${engine} PC zip`, { skip: !existsSync(path) }, async () => {
    const game = await openGame(new File([await openAsBlob(path)], "the_question-7.0-pc.zip"));
    assert.deepEqual([game.title, game.version, game.engine, game.renpyVersion], ["the question", "7.0", engine, version]);
    assert.ok(game.icon?.size > 1000, "an icon is found");
    assert.ok(game.files.length > 20);
  });
}
