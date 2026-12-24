import { SaveError, childrenOf, flatten, isEditable, openSave, parseValue } from "./save.js";

const $ = (id) => document.getElementById(id);
const MOST_ROWS = 300;

let save = null;
let selection = 0; // lets a newer file choice overtake one still being read
let screenshotUrl = null;
const changes = new Map(); // slot -> { value, text, error }
let unsaved = false;

function element(tag, properties = {}, ...children) {
  const made = Object.assign(document.createElement(tag), properties);
  made.append(...children);
  return made;
}

function fail(error) {
  console.error(error);
  $("error").textContent = error instanceof SaveError ? error.message : `This save can't be edited: ${error.message || error}.`;
  $("error").hidden = false;
}

const OWN_CLASS = /^renpy\.(?!(revertable|python)\.Revertable)/;
const OWN_NAME = /(^|\.)_|^bubble\.|^nvl_list$/;
const isInternal = ({ path, slot: { node } }) => OWN_NAME.test(path) || node.type === "global" || OWN_CLASS.test(node.cls ?? "");
const visible = (values) => ($("internal").checked ? values : values.filter((value) => !isInternal(value)));

const original = ({ slot: { node } }) => (node.type === "bool" ? (node.value ? "True" : "False") : String(node.value));

function describe(node) {
  const size = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  if (node.type === "none") return "empty (None)";
  if (node.type === "set") return size(node.items.length, "item, can't be edited", "items, can't be edited");
  if (node.type === "list" || node.type === "tuple" || /List$/.test(node.cls)) return size(node.items.length, "item", "items");
  if (node.type === "dict" || /Dict$/.test(node.cls)) return size(node.entries.length, "entry", "entries");
  if (node.type === "object") return node.cls.split(".").pop();
  return "can't be edited";
}

function showChanges() {
  const count = changes.size;
  const wrong = [...changes.values()].some(({ error }) => error);
  $("changed").textContent = count === 0 ? "No changes yet" : `${count} ${count === 1 ? "change" : "changes"}${wrong ? ", with a problem to fix" : ""}`;
  $("save").disabled = count === 0 || wrong;
  $("next").hidden = true;
}

/** One editable value. */
function valueRow(value, name) {
  const { slot } = value;
  const { node } = slot;
  const before = original(value);
  const text = changes.get(slot)?.text ?? before;

  let input;
  if (node.type === "bool") {
    input = element("select", {}, element("option", {}, "True"), element("option", {}, "False"));
  } else if (node.type === "str" && (before.length > 60 || before.includes("\n"))) {
    input = element("textarea", { rows: 3 });
  } else {
    input = element("input", { type: "text" });
  }
  Object.assign(input, { value: text, autocomplete: "off", spellcheck: false });

  const note = element("span", { className: "note" });
  const row = element("label", { className: "value" }, element("span", { className: "name" }, name), input, note);

  const update = () => {
    const change = changes.get(slot);
    row.classList.toggle("changed", Boolean(change));
    input.setAttribute("aria-invalid", Boolean(change?.error));
    const lines = [];
    if (change?.error) lines.push(change.error);
    if (change) lines.push(`Was ${before === "" ? "empty" : before.length > 80 ? `${before.slice(0, 80)}…` : before}.`);
    if (save.rollback(value).recent) lines.push("The game set this on the line you saved on, so it may set it again. To be sure, save one line later and edit that save.");
    note.textContent = lines.join(" ");
  };
  input.addEventListener("input", () => {
    // A text box turns \r\n into \n, so only a real edit counts as one.
    if (input.value === before) changes.delete(slot);
    else {
      const change = { value, text: input.value };
      try {
        change.replacement = node.type === "bool" ? input.value === "True" : parseValue(node, input.value);
      } catch (error) {
        change.error = error.message;
      }
      changes.set(slot, change);
    }
    unsaved = changes.size > 0;
    update();
    showChanges();
  });
  update();
  return row;
}

/** A value, or a collapsed list or object whose contents are built when it is opened. */
function treeRow(value) {
  const { node } = value.slot;
  if (isEditable(node)) return valueRow(value, value.label);
  const children = visible(childrenOf(value));
  if (!children.length) {
    return element("div", { className: "value" }, element("span", { className: "name" }, value.label), element("span", { className: "quiet" }, describe(node)));
  }
  const group = element("details", { className: "group" }, element("summary", {}, element("span", { className: "name" }, value.label), " ", element("span", { className: "quiet" }, describe(node))));
  group.addEventListener("toggle", () => {
    if (group.open && group.childElementCount === 1) group.append(rows(children, treeRow));
  });
  return group;
}

function rows(values, build) {
  const list = element("div", { className: "rows" }, ...values.slice(0, MOST_ROWS).map(build));
  if (values.length > MOST_ROWS) list.append(element("p", { className: "quiet" }, `Showing the first ${MOST_ROWS} of ${values.length}. Search to find the rest.`));
  return list;
}

function showValues() {
  const query = $("search").value.trim().toLowerCase();
  const variables = visible(save.variables);
  if (!query) {
    $("count").textContent = variables.length ? "" : "The game has stored no values of its own in this save yet.";
    $("values").replaceChildren(rows(variables, treeRow));
    return;
  }
  const current = (value) => (changes.get(value.slot)?.text ?? original(value)).toLowerCase();
  const found = visible(flatten(variables)).filter((value) => value.path.toLowerCase().includes(query) || current(value).includes(query));
  const rank = (value) => (current(value) === query || value.path.toLowerCase() === query ? 0 : 1);
  found.sort((a, b) => rank(a) - rank(b));
  $("count").textContent = found.length ? `${found.length} found` : "Nothing matches. Try part of the name, or the exact number the game shows.";
  $("values").replaceChildren(rows(found, (value) => valueRow(value, value.path)));
}

async function chooseSave(file) {
  if (unsaved && !confirm("Open another save? The changes you made to this one will be lost.")) return;
  const mine = ++selection;
  save = null;
  unsaved = false;
  changes.clear();
  $("error").hidden = $("editor").hidden = true;
  $("drop").classList.add("chosen");
  $("drop-title").textContent = file.name;
  $("drop-hint").textContent = "Reading…";
  try {
    const opened = await openSave(file);
    if (mine !== selection) return;
    save = opened;
    if (screenshotUrl) URL.revokeObjectURL(screenshotUrl);
    screenshotUrl = save.screenshot && URL.createObjectURL(save.screenshot);
    $("screenshot").hidden = !screenshotUrl;
    if (screenshotUrl) $("screenshot").src = screenshotUrl;
    $("save-title").textContent = save.title || "Unnamed save";
    $("save-time").textContent = save.time ? `Saved ${save.time.toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : "";
    $("file-name").textContent = save.name;
    $("search").value = "";
    showValues();
    showChanges();
    $("editor").hidden = false;
  } catch (error) {
    if (mine !== selection) return;
    fail(error);
  }
  $("drop-hint").textContent = "Choose a different save";
}

async function writeSave() {
  $("error").hidden = true;
  $("save").disabled = true;
  try {
    const file = await save.write([...changes.values()].map(({ value, replacement }) => [value, replacement]));
    const link = element("a", { href: URL.createObjectURL(file), download: file.name });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    unsaved = false;
    $("changed").textContent = `Saved as ${file.name}`;
    $("next").hidden = false;
    $("next").scrollIntoView({ block: "end" });
  } catch (error) {
    fail(error);
  }
  $("save").disabled = false;
}

$("file").addEventListener("change", (event) => {
  if (event.target.files[0]) chooseSave(event.target.files[0]);
  event.target.value = ""; // so the same file can be chosen again
});
$("search").addEventListener("input", showValues);
$("internal").addEventListener("change", showValues);
$("save").addEventListener("click", writeSave);
$("screenshot").addEventListener("error", () => ($("screenshot").hidden = true));
for (const type of ["dragover", "dragleave", "drop"]) {
  addEventListener(type, (event) => {
    event.preventDefault();
    $("drop").classList.toggle("over", type === "dragover");
    if (type === "drop" && event.dataTransfer.files[0]) chooseSave(event.dataTransfer.files[0]);
  });
}
addEventListener("beforeunload", (event) => {
  if (unsaved) event.preventDefault();
});

if (typeof DecompressionStream === "undefined") {
  fail(new SaveError("This browser is too old to edit saves. Use a current version of Chrome, Edge, Firefox or Safari."));
  $("file").disabled = true;
}
