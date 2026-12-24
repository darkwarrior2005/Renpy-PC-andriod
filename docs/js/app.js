import { convert } from "./convert.js";
import { GameError, openGame } from "./game.js";
import { loadPicture, makeIcons } from "./icons.js";
import { makeQr } from "./qr.js";
import { clearLeftovers } from "./scratch.js";
import { shareFile } from "./share.js";
import { createIdentity } from "./sign.js";

const $ = (id) => document.getElementById(id);
const DEFAULT_ICON = "data:image/svg+xml," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 16 16"><path d="M2 3h12v8H7l-3 3v-3H2z" fill="#a83a28"/></svg>',
);

let game = null;
let picture = null;
let selection = 0; // lets a newer file choice overtake one still being read
let resultUrl = null;
let sharing = null;
let sending = false;

function show(...visible) {
  for (const id of ["error", "details", "progress", "result"]) $(id).hidden = !visible.includes(id);
}

function fail(error) {
  console.error(error);
  $("error").textContent = error instanceof GameError
    ? error.message
    : `Something went wrong: ${error.message || error}. If the game is large, close other tabs, free some storage and try again.`;
}

function setPicture(image) {
  picture = image;
  $("icon").src = image.src;
}

const megabytes = (bytes) => `${Math.max(1, Math.round(bytes / 2 ** 20)).toLocaleString()} MB`;

async function chooseGame(file) {
  const mine = ++selection;
  game = null;
  show();
  $("drop").classList.add("chosen");
  $("drop-title").textContent = file.name;
  $("drop-hint").textContent = "Reading…";
  try {
    const opened = await openGame(file);
    const image = (opened.icon && (await loadPicture(opened.icon))) ||
      (await loadPicture(await (await fetch(DEFAULT_ICON)).blob()));
    if (mine !== selection) return;
    game = opened;
    setPicture(image);
    $("title").value = game.title;
    $("version").value = game.version;
    $("engine-field").hidden = game.engine !== null;
    $("engine").value = game.engine ?? 8;
    $("notes").replaceChildren(...describe(game));
    show("details");
  } catch (error) {
    if (mine !== selection) return;
    fail(error);
    show("error");
  }
  $("drop-hint").textContent = "Choose a different zip";
}

function describe({ renpyVersion, size, windowsOnly, uncompiled }) {
  const item = (text, warning) => {
    const li = document.createElement("li");
    li.textContent = text;
    if (warning) li.className = "warning";
    return li;
  };
  const notes = [item(`${renpyVersion ? `Made with Ren'Py ${renpyVersion.join(".")}` : "Ren'Py game"}, ${megabytes(size)} of game files.`)];
  if (renpyVersion && (renpyVersion[0] < 6 || (renpyVersion[0] === 6 && renpyVersion[1] < 99))) {
    notes.push(item("This game is very old (before Ren'Py 6.99), so it may not start on a phone.", true));
  }
  if (windowsOnly.length) {
    notes.push(item(`It includes Windows-only code (${windowsOnly[0]}). Features that use it won't work on a phone.`, true));
  }
  if (uncompiled.length) {
    notes.push(item(`Some scripts were never compiled and will be missing (${uncompiled[0]}). Start the game once on a PC, then zip it again.`, true));
  }
  return notes;
}

/** Keeps one signing key in this browser, so new versions install over old ones. */
async function getIdentity() {
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open("renpy2apk", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("keys");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const run = (mode, action) => new Promise((resolve, reject) => {
    const request = action(database.transaction("keys", mode).objectStore("keys"));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  let identity = await run("readonly", (store) => store.get("signing"));
  if (!identity) {
    identity = await createIdentity();
    await run("readwrite", (store) => store.put(identity, "signing"));
    navigator.storage?.persist?.();
  }
  return identity;
}

async function fetchShell(engine, onProgress) {
  const response = await fetch(`shells/renpy${engine}.apk`);
  if (!response.ok) throw new Error(`the Ren'Py ${engine} engine could not be downloaded (${response.status})`);
  const total = Number(response.headers.get("Content-Length"));
  const parts = [];
  let done = 0;
  for (const reader = response.body.getReader(); ;) {
    const { value, done: finished } = await reader.read();
    if (finished) return new Blob(parts);
    parts.push(value);
    done += value.length;
    if (total) onProgress(Math.min(1, done / total));
  }
}

/** The script that makes phones use the PC layout, or null when the game's phone layout was chosen. */
async function fetchLayout(engine) {
  if ($("layout").value === "phone") return null;
  const response = await fetch(`shells/renpy${engine}-layout.rpyc`);
  if (!response.ok) throw new Error(`part of the Ren'Py ${engine} engine could not be downloaded (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

function drawQr(text) {
  const grid = makeQr(text);
  const canvas = $("qr");
  const margin = 4; // scanners need this much white around the code
  const scale = 8;
  canvas.width = canvas.height = (grid.length + 2 * margin) * scale;
  const context = canvas.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#000";
  grid.forEach((row, y) => row.forEach((dark, x) => dark && context.fillRect((x + margin) * scale, (y + margin) * scale, scale, scale)));
}

function describeSharing({ online, active, finished }) {
  sending = active.length > 0;
  const lines = [];
  if (active.length === 1) lines.push(`Sending to a phone: ${Math.floor(active[0] * 100)}%.`);
  else if (sending) lines.push(`Sending to ${active.length} phones: ${active.map((f) => `${Math.floor(f * 100)}%`).join(", ")}.`);
  if (finished) lines.push(`Downloaded ${finished === 1 ? "once" : `${finished} times`}.`);
  if (!lines.length) lines.push(online ? "Ready to scan." : "Getting the link ready… If this doesn't change, check your internet connection.");
  $("share-status").textContent = lines.join(" ");
}

/** Shows a QR code and link that download the APK from this tab. */
function startSharing(blob, name) {
  sharing?.stop();
  sharing = null;
  $("share").hidden = !window.RTCPeerConnection;
  if ($("share").hidden) return;
  describeSharing({ online: false, active: [], finished: 0 });
  sharing = shareFile(blob, name, describeSharing);
  const link = new URL(`get/#${sharing.id}`, location.href).href;
  $("link").value = link;
  $("copy").textContent = "Copy link";
  drawQr(link);
}

const STEPS = { shell: ["Getting the Ren'Py engine", 0, 0.2], pack: ["Adding the game", 0.2, 0.6], sign: ["Signing the app", 0.8, 0.2] };

function progress(step, fraction) {
  const [label, start, share] = STEPS[step];
  if ($("step").textContent !== `${label}…`) $("step").textContent = `${label}…`;
  $("bar").value = start + share * fraction;
}

async function makeApk() {
  const options = {
    title: $("title").value.trim(),
    version: $("version").value.trim(),
    orientation: $("orientation").value,
  };
  const chosen = game;
  const engine = chosen.engine ?? Number($("engine").value);
  $("file").disabled = true;
  progress("shell", 0);
  show("progress");
  try {
    options.icons = await makeIcons(picture);
    const [shell, layout, identity] = await Promise.all([
      fetchShell(engine, (f) => progress("shell", f)), fetchLayout(engine), getIdentity(),
    ]);
    const { blob } = await convert({ shell, layout, game: chosen, options, identity, onProgress: progress });

    if (resultUrl) URL.revokeObjectURL(resultUrl);
    resultUrl = URL.createObjectURL(blob);
    $("download").href = resultUrl;
    const name = `${options.title}-${options.version}.apk`.replace(/[<>:"/\\|?*]/g, "");
    $("download").download = name;
    $("result-title").textContent = `${options.title} is ready (${megabytes(blob.size)})`;
    startSharing(blob, name);
    show("result");
    $("result-title").focus();
  } catch (error) {
    fail(error);
    show("error", "details");
  } finally {
    $("file").disabled = false;
  }
}

$("file").addEventListener("change", (event) => {
  if (event.target.files[0]) chooseGame(event.target.files[0]);
  event.target.value = ""; // so the same file can be chosen again
});
$("icon-file").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  const image = file && (await loadPicture(file));
  if (image) setPicture(image);
});
$("details").addEventListener("submit", (event) => {
  event.preventDefault();
  makeApk();
});
$("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("link").value);
    $("copy").textContent = "Copied";
  } catch {
    $("link").select(); // copying was refused, so leave it ready to copy by hand
  }
});
for (const type of ["dragover", "dragleave", "drop"]) {
  addEventListener(type, (event) => {
    event.preventDefault();
    $("drop").classList.toggle("over", type === "dragover");
    if (type === "drop" && event.dataTransfer.files[0] && !$("file").disabled) chooseGame(event.dataTransfer.files[0]);
  });
}
addEventListener("beforeunload", (event) => {
  if (!$("progress").hidden || sending) event.preventDefault();
});

clearLeftovers();
if (typeof DecompressionStream === "undefined" || !crypto.subtle) {
  fail(new GameError("This browser is too old to build APKs. Use a current version of Chrome, Edge, Firefox or Safari."));
  show("error");
  $("file").disabled = true;
}
