// The saves come from a small test game, one made with Ren'Py 8.6.2 and one with 7.8.7.
import assert from "node:assert/strict";
import { openAsBlob } from "node:fs";
import { test } from "node:test";
import { parsePickle } from "../docs/js/pickle.js";
import { SaveError, flatten, openSave, parseValue } from "../docs/js/save.js";
import { ApkWriter, readBytes, readZip } from "../docs/js/zip.js";

const load = async (engine) => new File([await openAsBlob(new URL(`saves/renpy${engine}-1-1-LT1.save`, import.meta.url))], "1-1-LT1.save");
const values = (save) => new Map(flatten(save.variables).map((v) => [v.path, v]));
const plain = (save) => Object.fromEntries([...values(save)].map(([path, v]) => [path, v.slot.node.value]));

function zip(files, name) {
  const writer = new ApkWriter();
  for (const [path, data] of Object.entries(files)) writer.add(path, data);
  const { entries, directory, end } = writer.finish();
  return new File([entries, directory, end], name);
}

const EDITS = {
  gold: 999, debt: 2 ** 31, huge: -(10n ** 30n), calm: -129, ratio: -1.25, met: true, name: "Zoë 日本 😀", uni: "",
  'stats["str"]': 77, 'stats["luck"]["day"]': 50, "stats[7]": "SEVEN", "player.hp": 1000, "player.friends[0]": "Cy",
  "bag[0]": "rope 2", "bag[2]": 300, "many[20]": "middle", "pair[1]": "2",
};

for (const engine of [8, 7]) {
  test(`Ren'Py ${engine}: reads a save`, async () => {
    const save = await openSave(await load(engine));
    assert.equal(save.title, "Chapter 1");
    assert.ok(save.time instanceof Date && save.screenshot.size > 0);
    const now = plain(save);
    assert.deepEqual([now.gold, now.name, now.nick, now.met, now.ratio, now.uni], [100, "Annie", "Ann", false, 0.5, "Zoë 日本"]);
    assert.equal(now.huge, 12345678901234567890n);
    assert.deepEqual([now['stats["luck"]["day"]'], now["player.title"], now["bag[4]"], now["many[0]"]], [2, "Hero", "key", "first"]);
  });

  test(`Ren'Py ${engine}: edits change only what was asked, and drop the signature`, async () => {
    const save = await openSave(await load(engine));
    const before = plain(save);
    const at = values(save);
    const file = await save.write(Object.entries(EDITS).map(([path, value]) => [at.get(path), value]));
    assert.equal(file.name, "1-1-LT1.save");
    assert.deepEqual(plain(await openSave(file)), { ...before, ...EDITS });

    const names = (await readZip(file)).map((e) => e.name);
    assert.ok((await readZip(await load(engine))).some((e) => e.name === "signatures"));
    assert.deepEqual(names, ["screenshot.png", "extra_info", "json", "renpy_version", "log"]);
    assert.deepEqual(plain(await openSave(await save.write([]))), before);
  });

  test(`Ren'Py ${engine}: old values that loading restores are found`, async () => {
    const save = await openSave(await load(engine));
    const recent = [...values(save)].filter(([path, v]) => !/^_|^bubble/.test(path) && save.rollback(v).recent).map(([path]) => path);
    assert.deepEqual(recent.sort(), ["bag[1]", "bag[4]", "late", "many[41]", "player.title", 'stats["luck"]["day"]']);
    const slots = (path) => save.rollback(values(save).get(path)).slots.size;
    // The value now, plus one for each time the game changed it (gold) or its container (player, bag).
    assert.deepEqual([slots("gold"), slots("player.hp"), slots("bag[0]"), slots("met")], [3, 3, 3, 1]);
  });

  test(`Ren'Py ${engine}: damaged saves are refused, never misread`, async () => {
    const log = await readBytes((await readZip(await load(engine))).find((e) => e.name === "log"));
    for (let cut = 0; cut < log.length; cut += 97) assert.throws(() => parsePickle(log.slice(0, cut)), Error);
    await assert.rejects(openSave(zip({ log: log.slice(0, 500) }, "1.save")));
  });
}

test("whole files of junk end in an error", () => {
  for (let op = 0; op < 256; op++) {
    try {
      parsePickle(Uint8Array.of(op, 255, 255, 255, 255, 255, 255, 255, 255, 10, 10));
    } catch (error) {
      assert.ok(error instanceof Error && !(error instanceof TypeError), `opcode ${op}: ${error.stack}`);
    }
  }
});

test("explains files that aren't saves", async () => {
  const data = new Uint8Array(4);
  await assert.rejects(openSave(new File([data], "persistent")), /shared settings/);
  await assert.rejects(openSave(new File([data], "a.save")), SaveError);
  await assert.rejects(openSave(zip({ "g/game/script.rpyc": data }, "g.zip")), /This is a game/);
  await assert.rejects(openSave(zip({ log: Uint8Array.of(0x4e, 0x2e) }, "a.save")), SaveError);
});

test("checks typed values", () => {
  assert.equal(parseValue({ type: "int" }, " -12 "), -12);
  assert.equal(parseValue({ type: "int" }, "99999999999999999999"), 99999999999999999999n);
  assert.equal(parseValue({ type: "float" }, "1e3"), 1000);
  assert.equal(parseValue({ type: "str" }, " a "), " a ");
  for (const text of ["", "1.5", "ten"]) assert.throws(() => parseValue({ type: "int" }, text), SaveError);
  for (const text of ["", "x", "1e999"]) assert.throws(() => parseValue({ type: "float" }, text), SaveError);
});
