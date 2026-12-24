// Combines a prebuilt Ren'Py shell APK with a game.

import { GameError, isUnwanted } from "./game.js";
import { ANY_ORIENTATION, LANDSCAPE, PORTRAIT, editManifest, editResourceTable } from "./resources.js";
import { readArchive, withChecksums } from "./rpa.js";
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
 *   layout       bytes of the engine's layout script, or null to use the game's own phone layout
 *   game         result of openGame()
 *   options      { title, version, orientation, icons }; icons maps APK paths to PNG bytes
 *   identity     result of createIdentity()
 *   onProgress   called with (step, fraction)
 */
export async function convert({ shell, layout = null, game, options, identity, onProgress = () => {} }) {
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
  const report = (bytes) => onProgress("pack", Math.min(1, (done += bytes) / game.size));
  const archives = game.files.filter((f) => /\.rpa$/i.test(f.name));
  const indexes = new Map(game.files.filter((f) => /\.rpi$/i.test(f.name)).map((f) => [f.name.slice(0, -4), f.entry]));
  for (const { name, entry } of game.files) {
    if (/\.rp[ai]$/i.test(name)) continue;
    apk.add(assetPath(name), await readEntry(entry), { crc: entry.crc });
    report(entry.size);
  }

  // On Android, Ren'Py can't open an archive that is itself inside the APK, so unpack them all.
  // When a file is in several places Ren'Py uses the loose one, then the last archive by name.
  archives.sort((a, b) => (a.name < b.name ? 1 : -1));
  for (const { name, entry } of archives) {
    const index = indexes.get(name.slice(0, -4));
    const archive = await readEntry(entry);
    const files = (await readArchive(archive, index && (await readEntry(index)))) ?? [];
    for await (const { name: path, data, crc } of withChecksums(archive, files)) {
      if (!isUnwanted(path)) apk.add(assetPath(path), data, { crc }); // add() skips names it already has
      report(data.size);
    }
  }

  const isGame = (pattern) => [...apk.names].some((name) => pattern.test(name));
  if (!isGame(/^assets\/x-game\/.*\.rpyc$/i)) {
    throw new GameError("This game's scripts are locked in a format that Ren'Py doesn't use, so they can't be moved to a phone.");
  }
  if (layout) apk.add(assetPath("renpy2apk_layout.rpyc"), layout);
  if (apk.names.size > 65535) throw new GameError("This game has more than 65,535 files, which is more than an Android app can hold.");
  if (game.renpyVersion && !isGame(/^assets\/x-game\/x-script_version\./)) {
    // Tells the newer engine to keep behaving like the one the game was made with.
    apk.add(assetPath("script_version.txt"), new TextEncoder().encode(`(${game.renpyVersion.join(", ")})`));
  }
  if (apk.size > MAX_APK - 16 * 1024 * 1024) throw tooBig();

  const signed = await signApk(apk.finish(), identity, (f) => onProgress("sign", f));
  return { blob: signed, packageName, versionCode };
}

/** Ren'Py prefixes every part of an asset's path, because Android ignores some names. */
const assetPath = (name) => "assets/" + `game/${name}`.split("/").map((part) => `x-${part}`).join("/");
