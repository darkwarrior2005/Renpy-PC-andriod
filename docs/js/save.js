// Opens Ren'Py save files, lists the game's values and writes changed copies.

import { parsePickle, patchPickle } from "./pickle.js";
import { ApkWriter, crc32, rawData, readBytes, readEntry, readZip } from "./zip.js";

export class SaveError extends Error {}

const EDITABLE = new Set(["int", "float", "str", "bool"]);
export const isEditable = (node) => EDITABLE.has(node.type);

const sameKey = (a, b) => a === b || (EDITABLE.has(a.type) && a.type === b.type && a.value === b.value);
const find = (dict, name) => dict?.entries?.find(({ key }) => key.type === "str" && key.value === name)?.slot;
const attribute = (object, name) => find(object?.state, name)?.node;
/** Classes with __slots__ keep their state as a pair, with the ordinary attributes first. */
const attributes = ({ state }) => (state?.type === "tuple" ? state.items[0]?.node : state)?.entries ?? [];

const keyText = (key) => (key.type === "str" ? JSON.stringify(key.value) : "value" in key ? String(key.value) : key.type);

/** The values directly inside a list, dictionary or object, as [{ label, path, slot, within, kind, key }]. */
export function childrenOf(within) {
  const { node } = within.slot;
  if (node.type === "set" || !node.items) return [];
  const child = (label, slot, kind, key) => ({ label, path: within.path + label, slot, within, kind, key });
  return [
    ...attributes(node).filter(({ key }) => key.type === "str").map(({ key, slot }) => child(`.${key.value}`, slot, "attribute", key)),
    ...node.entries.map(({ key, slot }) => child(`[${keyText(key)}]`, slot, "entry", key)),
    ...node.items.map((slot, index) => child(`[${index}]`, slot, "item", index)),
  ];
}

const same = (a, b) => a === b || a.node === b.node || (isEditable(a.node) && sameKey(a.node, b.node));

/** What a list held before a change. Ren'Py stores short lists whole, and only the differences for long ones. */
function olderItems(record, items) {
  if (record.type !== "object" || !attribute(record, "pre")) return record.items ?? [];
  const kept = items.slice(attribute(record, "start").value, attribute(record, "end").value);
  return [...attribute(record, "pre").items, ...kept, ...attribute(record, "post").items];
}

/** Finds where items[index] was in the older list, or -1 when that isn't certain. */
function olderIndex(items, index, older) {
  const kept = older.indexOf(items[index]);
  if (kept >= 0) return kept;
  const shift = older.length - items.length;
  const before = items.slice(0, index).every((item, i) => older[i] && same(item, older[i]));
  const after = items.slice(index + 1).every((item, i) => older[index + 1 + i + shift] && same(item, older[index + 1 + i + shift]));
  const matches = (at) => older[at] !== undefined && same(items[index], older[at]);
  if (matches(index) || (shift === 0 && before && after)) return index;
  if (after && matches(index + shift)) return index + shift;
  return -1;
}

/** The first step of the rollback log that loading undoes, following RollbackLog.rollback_core. */
function firstUndone(log) {
  const flag = (i, name) => attribute(log[i].node, name)?.value === true;
  let first = log.length - 1;
  while (first > 0 && !flag(first, "retain_after_load") && !flag(first - 1, "hard_checkpoint") && !flag(first - 1, "not_greedy")) first--;
  return first >= 0 && flag(first, "retain_after_load") ? first + 1 : first;
}

/**
 * Loading a save undoes changes back to the start of the line it was made on, using old values
 * kept in the rollback log. An edit has to change those too, or the game puts the old value back.
 * Returns { slots, recent }; recent means the game changed this value on that last line.
 */
function rollbackSlots(log, undoneFrom, { slot, within, kind, key }) {
  const slots = new Set([slot]);
  const parent = within?.slot.node;
  let recent = false;
  let items = parent?.items;
  let index = key;

  const visit = (old, undone) => {
    if (old?.node.type === slot.node.type) slots.add(old);
    if (undone && !(old && same(old, slot))) recent = true;
  };

  for (let i = log.length - 1; i >= 0; i--) {
    const step = log[i].node;
    const undone = i >= undoneFrom;

    if (kind === "variable") {
      const dot = key.lastIndexOf(".");
      const old = find(find(attribute(step, "stores"), key.slice(0, dot))?.node, key.slice(dot + 1));
      if (old) visit(old, undone);
      continue;
    }
    const objects = attribute(step, "objects")?.items ?? [];
    for (let j = objects.length - 1; j >= 0; j--) {
      const [object, record] = objects[j].node.items ?? [];
      if (object?.node !== parent || !record || record.node.type === "none") continue;
      if (kind === "attribute") {
        visit(record.node.entries?.find((e) => sameKey(e.key, key))?.slot, undone);
      } else if (kind === "entry") {
        visit(record.node.items?.find((pair) => pair.node.items?.length === 2 && sameKey(pair.node.items[0].node, key))?.node.items[1], undone);
      } else if (index >= 0) {
        const older = olderItems(record.node, items);
        index = olderIndex(items, index, older);
        items = older;
        visit(older[index], undone);
      }
    }
  }
  // A value inside something that is itself replaced on load goes with it.
  if (within && rollbackSlots(log, undoneFrom, within).recent) recent = true;
  return { slots, recent };
}

/** Reads a save. Throws SaveError when the file isn't one. */
export async function openSave(file) {
  let entries;
  try {
    entries = await readZip(file);
  } catch {
    throw new SaveError(/^persistent/.test(file.name)
      ? "This is the game's shared settings file, not a save. Ren'Py throws it away if it is changed, so it can't be edited here. Choose a file that ends in .save."
      : `"${file.name}" isn't a Ren'Py save. Choose a file that ends in .save.`);
  }
  const entry = (name) => entries.find((e) => e.name === name);
  if (!entry("log")) {
    throw new SaveError(entries.some((e) => /(^|\/)game\//.test(e.name))
      ? "This is a game, not a save. Choose a file that ends in .save."
      : `"${file.name}" isn't a Ren'Py save. Choose a file that ends in .save.`);
  }

  const bytes = await readBytes(entry("log"));
  const pickle = parsePickle(bytes);
  const [roots, rollback] = pickle.root.items?.map((slot) => slot.node) ?? [];
  if (!roots?.entries || !rollback) throw new SaveError("This save has a layout the page doesn't know, so it can't be edited.");
  const log = attribute(rollback, "log")?.items ?? [];
  const undoneFrom = firstUndone(log);

  const variables = roots.entries
    .filter(({ key }) => key.type === "str")
    .map(({ key, slot }) => ({
      label: key.value.replace(/^store\./, ""),
      path: key.value.replace(/^store\./, ""),
      slot,
      kind: "variable",
      key: key.value.includes(".") ? key.value : `store.${key.value}`,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));

  let details = {};
  try {
    details = JSON.parse(new TextDecoder().decode(await readBytes(entry("json"))));
  } catch {} // Old saves have none, and it is only used for display.

  return {
    name: file.name,
    title: details._save_name || "",
    time: details._ctime ? new Date(details._ctime * 1000) : null,
    screenshot: entry("screenshot.png") ? (await readEntry(entry("screenshot.png"))).slice(0, undefined, "image/png") : null,
    variables,
    rollback: (value) => rollbackSlots(log, undoneFrom, value),

    /** Returns a changed save. `changes` is a list of [value from this save, new value]. */
    async write(changes) {
      const edits = new Map();
      for (const [value, replacement] of changes) {
        for (const slot of rollbackSlots(log, undoneFrom, value).slots) edits.set(slot, replacement);
      }
      const changed = patchPickle(bytes, pickle, edits);
      parsePickle(changed); // never hand out a file that can't be read back

      const writer = new ApkWriter();
      for (const e of entries) {
        if (e.name === "signatures") continue; // Ren'Py refuses a wrong signature, but only asks about a missing one.
        if (e.name === "log") {
          const packed = await new Response(new Blob([changed]).stream().pipeThrough(new CompressionStream("deflate-raw"))).blob();
          writer.add("log", packed, { method: 8, crc: crc32(changed), size: changed.length });
        } else {
          writer.add(e.name, await rawData(e), e);
        }
      }
      const { entries: data, directory, end } = writer.finish();
      return new File([data, directory, end], file.name, { type: "application/octet-stream" });
    },
  };
}

/** Turns typed text into a value of the same type as `node`. Throws SaveError with advice if it can't. */
export function parseValue(node, text) {
  if (node.type === "str" || node.type === "bool") return text;
  const trimmed = text.trim();
  if (node.type === "int") {
    if (!/^[+-]?\d{1,600}$/.test(trimmed)) throw new SaveError("Enter a whole number.");
    const value = BigInt(trimmed.replace(/^\+/, ""));
    return Number.isSafeInteger(Number(value)) ? Number(value) : value;
  }
  const value = Number(trimmed);
  if (!trimmed || !Number.isFinite(value)) throw new SaveError("Enter a number.");
  return value;
}

/** Every editable value at any depth, for searching. */
export function flatten(variables, limit = 20000) {
  const found = [];
  const seen = new Set();
  const queue = [...variables];
  for (let i = 0; i < queue.length && found.length < limit; i++) {
    const value = queue[i];
    const { node } = value.slot;
    if (isEditable(node)) found.push(value);
    else if (node.items && !seen.has(node)) {
      seen.add(node);
      queue.push(...childrenOf(value));
    }
  }
  return found;
}
