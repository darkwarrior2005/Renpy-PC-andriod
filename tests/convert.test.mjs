// Converts real games with the real shells, then lets Google's own tools judge the
// result. Skipped unless tools/build_shells.py and the sample zips are in place.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createWriteStream, existsSync, globSync, mkdirSync, openAsBlob } from "node:fs";
import { Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { convert } from "../docs/js/convert.js";
import { openGame } from "../docs/js/game.js";
import { createIdentity } from "../docs/js/sign.js";
import { readBytes, readZip } from "../docs/js/zip.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const sdk = `${root}toolchain/android-sdk`;
const buildTools = globSync(`${sdk}/build-tools/*`).sort().at(-1);
const java = `${root}toolchain/jdk-21/bin/java.exe`;

for (const engine of [8, 7]) {
  const shellPath = `${root}docs/shells/renpy${engine}.apk`;
  const gamePath = `${root}toolchain/samples/${engine}/the_question-7.0-pc.zip`;
  const ready = buildTools && existsSync(shellPath) && existsSync(gamePath);

  test(`converts a Ren'Py ${engine} game`, { skip: !ready }, async () => {
    const shell = await openAsBlob(shellPath);
    const game = await openGame(new File([await openAsBlob(gamePath)], "the_question-7.0-pc.zip"));
    const icon = new Uint8Array([1, 2, 3]);
    const { blob, packageName, versionCode } = await convert({
      shell,
      game,
      identity: await createIdentity(),
      options: {
        title: "The Question & Ünïcode 質問",
        version: "7.0-beta",
        orientation: "portrait",
        icons: new Map([["res/mipmap-mdpi-v4/icon.png", icon]]),
      },
    });

    mkdirSync(`${root}toolchain/output`, { recursive: true });
    const out = `${root}toolchain/output/question${engine}.apk`;
    await blob.stream().pipeTo(Writable.toWeb(createWriteStream(out)));

    const verified = execFileSync(java, ["-jar", `${buildTools}/lib/apksigner.jar`, "verify", "--verbose", out], { encoding: "utf8" });
    assert.match(verified, /v2 scheme \(APK Signature Scheme v2\): true/);
    execFileSync(`${buildTools}/zipalign.exe`, ["-c", "-P", "16", "4", out]);

    const badging = execFileSync(`${buildTools}/aapt2.exe`, ["dump", "badging", out], { encoding: "utf8" });
    assert.ok(badging.includes(`package: name='${packageName}' versionCode='${versionCode}' versionName='7.0-beta'`), badging);
    assert.ok(badging.includes("application-label:'The Question & Ünïcode 質問'"), badging);
    assert.match(badging, /native-code: .*'arm64-v8a'/);
    const manifest = execFileSync(`${buildTools}/aapt2.exe`, ["dump", "xmltree", "--file", "AndroidManifest.xml", out], { encoding: "utf8" });
    assert.match(manifest, /screenOrientation\(0x0101001e\)=1/);
    assert.ok(!manifest.includes("shellpackage") && !manifest.includes("RENPY2APK"), manifest);
    const table = execFileSync(`${buildTools}/aapt2.exe`, ["dump", "resources", out], { encoding: "utf8", maxBuffer: 1 << 28 });
    assert.ok(table.includes(`Package name=${packageName} id=7f`) && !table.includes("RENPY2APK"), "resource table");

    const apk = new Map((await readZip(blob)).map((e) => [e.name, e]));
    assert.deepEqual(await readBytes(apk.get("res/mipmap-mdpi-v4/icon.png")), icon);
    assert.equal(apk.get("resources.arsc").method, 0);
    assert.equal(apk.get("lib/arm64-v8a/librenpython.so").method, 8, "libraries must be compressed");
    for (const { name, entry } of game.files) {
      const packed = apk.get("assets/" + `game/${name}`.split("/").map((p) => `x-${p}`).join("/"));
      assert.equal(packed?.method, 0, name);
      assert.equal(packed.crc, entry.crc, name);
    }
  });
}
