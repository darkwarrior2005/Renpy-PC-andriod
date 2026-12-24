// Combines a prebuilt Ren'Py shell APK with a game.

import { GameError } from "./game.js";
import { ANY_ORIENTATION, LANDSCAPE, PORTRAIT, editManifest, editResourceTable } from "./resources.js";
import { signApk } from "./sign.js";
import { ApkWriter, rawData, readBytes, readEntry, readZip } from "./zip.js";

// These must match tools/build_shells.py.
const SHELL_PACKAGE = "com.renpy2apk.shellpackage";
const SHELL_TITLE = "RENPY2APK_TITLE";
const SHELL_VERSION = "987.654.321";

// Android refuses APKs of 2 GB and more.
export const MAX_APK = 2 ** 31 - 1;

const ORIENTATIONS = { landscape: LANDSCAPE, portrait: PORTRAIT, any: ANY_ORIENTATION };

/** A stable app id, so a newer version of a game replaces the older one. */
export async function packageNameFor(title) {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 40);
  if (slug.length > 2) return `com.renpy2apk.vn_${slug}`;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(title)));
  return `com.renpy2apk.vn_${[...hash.slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Builds the APK.
 *   shell        Blob of the shell APK for the game's engine
 *   game         result of openGame()
 *   options      { title, version, orientation, icons }; icons maps APK paths to PNG bytes
 *   identity     result of createIdentity()
 *   onProgress   called with (step, fraction)
 */
export async function convert({ shell, game, options, identity, onProgress = () => {} }) {
  const { title, version, orientation = "landscape", icons = new Map() } = options;
  const tooBig = () => new GameError(
    `This game is too big. Android doesn't install APKs over 2 GB, and this one holds ${(game.size / 2 ** 30).toFixed(1)} GB.`,
  );
  if (game.size + shell.size > MAX_APK) throw tooBig();

  const packageName = await packageNameFor(title);
  const edit = (text) => {
    if (text === SHELL_TITLE) return title;
    if (text === SHELL_VERSION) return version;
    return text.replaceAll(SHELL_PACKAGE, packageName);
  };
  const versionCode = Math.floor(Date.now() / 1000); // always newer than the last conversion

  const apk = new ApkWriter();
  for (const entry of await readZip(shell)) {
    if (/^META-INF\/(MANIFEST\.MF|.*\.(SF|RSA|DSA|EC))$/.test(entry.name)) continue; // the old signature
    if (entry.name === "AndroidManifest.xml") {
      apk.add(entry.name, editManifest(await readBytes(entry), { edit, versionCode, orientation: ORIENTATIONS[orientation] }));
    } else if (entry.name === "resources.arsc") {
      apk.add(entry.name, editResourceTable(await readBytes(entry), { edit, packageName }));
    } else if (icons.has(entry.name)) {
      apk.add(entry.name, icons.get(entry.name));
    } else {
      apk.add(entry.name, await rawData(entry), entry);
    }
  }

  // Ren'Py reads uncompressed files straight from the APK, so nothing is compressed.
  let done = 0;
  for (const { name, entry } of game.files) {
    onProgress("pack", done / game.size);
    apk.add(assetPath(name), await readEntry(entry), { crc: entry.crc });
    done += entry.size;
  }
  if (game.renpyVersion && !game.hasVersionMarker) {
    // Tells the newer engine to keep behaving like the one the game was made with.
    apk.add(assetPath("script_version.txt"), new TextEncoder().encode(`(${game.renpyVersion.join(", ")})`));
  }
  if (apk.size > MAX_APK - 16 * 1024 * 1024) throw tooBig();

  const signed = await signApk(apk.finish(), identity, (f) => onProgress("sign", f));
  return { blob: signed, packageName, versionCode };
}

/** Ren'Py prefixes every part of an asset's path, because Android ignores some names. */
const assetPath = (name) => "assets/" + `game/${name}`.split("/").map((part) => `x-${part}`).join("/");
