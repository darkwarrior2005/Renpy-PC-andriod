// Makes QR codes (versions 1 to 6, error correction level M), enough for links up to 106 bytes.

// Per version: error correction bytes per block, number of blocks, data bytes per block.
const VERSIONS = [[10, 1, 16], [16, 1, 28], [26, 1, 44], [18, 2, 32], [24, 2, 43], [16, 4, 27]];

const EXP = [];
const LOG = [];
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = EXP[i + 255] = x;
  LOG[x] = i;
  x = x & 128 ? (x << 1) ^ 0x11d : x << 1;
}
const multiply = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function errorCorrection(data, count) {
  let generator = [1];
  for (let i = 0; i < count; i++) {
    generator = [...generator, 0].map((value, at) => value ^ multiply(generator[at - 1] ?? 0, EXP[i]));
  }
  const rest = [...data, ...Array(count).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const factor = rest[i];
    generator.forEach((value, at) => (rest[i + at] ^= multiply(value, factor)));
  }
  return rest.slice(data.length);
}

function codewords(bytes, [ecSize, blocks, blockSize]) {
  const capacity = blocks * blockSize;
  const bits = [4, bytes.length].map((value, i) => value.toString(2).padStart(i ? 8 : 4, "0")).join("") +
    [...bytes].map((byte) => byte.toString(2).padStart(8, "0")).join("") + "0000";
  const data = bits.match(/.{1,8}/g).map((byte) => parseInt(byte.padEnd(8, "0"), 2));
  for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);

  const parts = Array.from({ length: blocks }, (_, i) => data.slice(i * blockSize, (i + 1) * blockSize));
  const interleave = (lists) => lists[0].flatMap((_, i) => lists.map((list) => list[i]));
  return [...interleave(parts), ...interleave(parts.map((part) => errorCorrection(part, ecSize)))];
}

const MASKS = [
  (x, y) => (x + y) % 2, (x, y) => y % 2, (x) => x % 3, (x, y) => (x + y) % 3,
  (x, y) => ((y >> 1) + Math.floor(x / 3)) % 2, (x, y) => ((x * y) % 2) + ((x * y) % 3),
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2,
];

function draw(words, version, mask) {
  const size = 17 + 4 * version;
  const grid = Array.from({ length: size }, () => Array(size).fill(null));
  const square = (left, top, radius, isDark) => {
    for (let y = -radius; y <= radius; y++) {
      for (let x = -radius; x <= radius; x++) {
        if (grid[top + y]?.[left + x] !== undefined) grid[top + y][left + x] = isDark(Math.max(Math.abs(x), Math.abs(y)));
      }
    }
  };
  for (const [x, y] of [[3, 3], [size - 4, 3], [3, size - 4]]) square(x, y, 4, (ring) => ring !== 2 && ring !== 4);
  if (version > 1) square(size - 7, size - 7, 2, (ring) => ring !== 1);
  for (let i = 8; i < size - 8; i++) grid[6][i] = grid[i][6] = i % 2 === 0;

  // The mask number, protected by its own check bits. Level M is 00.
  let check = mask << 10;
  for (let bit = 12; bit >= 10; bit--) if (check >> bit) check ^= 0x537 << (bit - 10);
  const format = ((mask << 10) | check) ^ 0x5412;
  for (let i = 0; i < 15; i++) {
    const dark = Boolean((format >> i) & 1);
    grid[i < 6 ? i : i < 8 ? i + 1 : size - 15 + i][8] = dark;
    grid[8][i < 8 ? size - 1 - i : i < 9 ? 7 : 14 - i] = dark;
  }
  grid[size - 8][8] = true;

  let at = 0;
  for (let right = size - 1, up = true; right > 0; right -= 2, up = !up) {
    if (right === 6) right--;
    for (let step = 0; step < size; step++) {
      const y = up ? size - 1 - step : step;
      for (const x of [right, right - 1]) {
        if (grid[y][x] !== null) continue;
        const bit = ((words[at >> 3] ?? 0) >> (7 - (at & 7))) & 1;
        grid[y][x] = Boolean(bit) !== (MASKS[mask](x, y) === 0);
        at++;
      }
    }
  }
  return grid;
}

/** How hard a pattern is to scan: long runs, solid squares, false corner marks and uneven colour. */
function penalty(grid) {
  const size = grid.length;
  let score = 0;
  for (const lines of [grid, grid[0].map((_, x) => grid.map((row) => row[x]))]) {
    for (const line of lines) {
      const text = line.map(Number).join("");
      for (const [run] of text.matchAll(/0{5,}|1{5,}/g)) score += run.length - 2;
      score += 40 * [...text.matchAll(/(?=10111010000|00001011101)/g)].length;
    }
  }
  for (let y = 1; y < size; y++) {
    for (let x = 1; x < size; x++) {
      if (grid[y][x] === grid[y - 1][x] && grid[y][x] === grid[y][x - 1] && grid[y][x] === grid[y - 1][x - 1]) score += 3;
    }
  }
  const dark = grid.flat().filter(Boolean).length / size ** 2;
  return score + 10 * Math.floor(Math.abs(dark - 0.5) * 20);
}

/** The QR code for a text, as rows of true (dark) and false. */
export function makeQr(text, masks = [0, 1, 2, 3, 4, 5, 6, 7]) {
  const bytes = new TextEncoder().encode(text);
  const index = VERSIONS.findIndex(([, blocks, blockSize]) => bytes.length + 2 <= blocks * blockSize);
  if (index < 0) throw new Error("the link is too long for a QR code");
  const words = codewords(bytes, VERSIONS[index]);
  return masks.map((mask) => draw(words, index + 1, mask))
    .map((grid) => ({ grid, score: penalty(grid) }))
    .reduce((best, next) => (next.score < best.score ? next : best)).grid;
}
