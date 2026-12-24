import assert from "node:assert/strict";
import { test } from "node:test";
import { makeQr } from "../docs/js/qr.js";

const link = (length) => "https://example.com/get/#".padEnd(length, "aZ09-_");

test("QR codes grow with the link", () => {
  for (const [length, size] of [[14, 21], [26, 25], [42, 29], [62, 33], [84, 37], [106, 41]]) {
    assert.equal(makeQr("x".repeat(length)).length, size);
  }
  assert.throws(() => makeQr(link(107)), /too long/);
});

test("QR codes match a known one", () => {
  // Made with qrcode-terminal, level M, mask 0.
  const rows = makeQr("ren'py", [0]).map((row) => parseInt(row.map(Number).join(""), 2).toString(16));
  assert.deepEqual(rows, KNOWN);
});

const KNOWN = ["1fc77f","105b41","17475d","17435d","17575d","104641","1fd57f","400","154112","1536a3","1a5aef","18a3b3","4d6e1","1465","1fc513","104c4b","175143","174692","175ef9","1043a2","1fd2db"];
