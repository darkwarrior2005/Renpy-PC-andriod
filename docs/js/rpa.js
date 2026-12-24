// Lists the files inside Ren'Py's .rpa archives, without copying their data.

import { parsePickle } from "./pickle.js";
import { crc32 } from "./zip.js";

const BLOCK = 32 * 1024 * 1024;

const latin1 = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));

async function readIndex(blob) {
  const plain = new Response(blob.stream().pipeThrough(new DecompressionStream("deflate")));
  return parsePickle(new Uint8Array(await plain.arrayBuffer())).root;
}

/** The bytes in an index's third column, which each Python version pickles differently. */
function prefixBytes(node) {
  if (!node) return new Uint8Array();
  if (node.type === "bytes") return node.value;
  if (node.type === "str") return latin1(node.value);
  const text = node.args?.items[0]?.node; // bytes from Python 3 in an old format: encode(text, "latin1")
  return text?.type === "str" ? latin1(text.value) : new Uint8Array();
}

/**
 * Returns the archive's files as [{ name, data, start, end }], or null when it isn't in a format
 * Ren'Py itself reads. data is a Blob; start and end are missing for files stored in pieces. `index` is the separate .rpi file of the oldest format.
 */
export async function readArchive(archive, index) {
  const header = await archive.slice(0, 40).text();
  let root;
  let key = 0;
  if (header.startsWith("RPA-3.0 ")) {
    key = parseInt(header.slice(25, 33), 16);
    root = await readIndex(archive.slice(parseInt(header.slice(8, 24), 16)));
  } else if (header.startsWith("RPA-2.0 ")) {
    root = await readIndex(archive.slice(parseInt(header.slice(8, 24), 16)));
  } else if (index) {
    root = await readIndex(index);
  } else {
    return null;
  }

  const unmask = (node) => Number(BigInt(node.value) ^ BigInt(key));
  return root.entries.map(({ key: name, slot }) => {
    let range;
    const parts = slot.node.items.flatMap(({ node }) => {
      const [offset, length, prefix] = node.items.map((s) => s.node);
      const start = unmask(offset);
      const end = start + unmask(length);
      if (!(start >= 0 && end >= start && end <= archive.size)) throw new Error("an .rpa archive is damaged");
      range = { start, end };
      return [prefixBytes(prefix), archive.slice(start, end)];
    });
    if (parts.length === 2 && !parts[0].length) return { name: name.value, data: parts[1], ...range };
    return { name: name.value, data: new Blob(parts) };
  });
}

/**
 * Yields each of the archive's files with its crc. Neighbouring files are read together, because
 * browsers stop reading a large Blob after a few thousand separate reads.
 */
export async function* withChecksums(archive, files) {
  const inPlace = files.filter((f) => f.end !== undefined).sort((a, b) => a.start - b.start);
  for (let i = 0; i < inPlace.length; ) {
    const from = inPlace[i].start;
    let to = inPlace[i].end;
    let next = i + 1;
    while (next < inPlace.length && inPlace[next].end - from <= BLOCK) to = Math.max(to, inPlace[next++].end);
    const block = new Uint8Array(await archive.slice(from, to).arrayBuffer());
    for (; i < next; i++) yield { ...inPlace[i], crc: crc32(block.subarray(inPlace[i].start - from, inPlace[i].end - from)) };
  }
  for (const file of files) {
    if (file.end === undefined) yield { ...file, crc: crc32(new Uint8Array(await file.data.arrayBuffer())) };
  }
}
