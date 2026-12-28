/**
 * A small QR code maker for showing a link in the terminal.
 * Byte mode, error-correction level L, versions 1 to 6 (up to 134 bytes): enough for a link, small enough to scan.
 */

// One entry per version: data codewords in total, error-correction codewords per block, number of blocks.
const VERSIONS = Object.freeze([
  { version: 1, data: 19, ecPerBlock: 7, blocks: 1 },
  { version: 2, data: 34, ecPerBlock: 10, blocks: 1 },
  { version: 3, data: 55, ecPerBlock: 15, blocks: 1 },
  { version: 4, data: 80, ecPerBlock: 20, blocks: 1 },
  { version: 5, data: 108, ecPerBlock: 26, blocks: 1 },
  { version: 6, data: 136, ecPerBlock: 18, blocks: 2 },
]);

// Mode (4 bits) + length (8 bits) + terminator (4 bits).
const HEADER_BYTES = 2;
const BYTE_MODE = 0b0100;
const PAD_BYTES = [0xec, 0x11];
const FIELD_POLY = 0x11d;
const FORMAT_POLY = 0x537;
const FORMAT_MASK = 0x5412;
const LEVEL_L = 0b01;
const QUIET_ZONE = 2;

const MASKS = Object.freeze([
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
]);

function fieldMultiply(a, b) {
  let product = 0;
  for (let bit = 7; bit >= 0; bit -= 1) {
    product = (product << 1) ^ ((product >>> 7) * FIELD_POLY);
    product ^= ((b >>> bit) & 1) * a;
  }
  return product;
}

function generatorPoly(degree) {
  const poly = new Array(degree).fill(0);
  poly[degree - 1] = 1;
  let root = 1;
  for (let step = 0; step < degree; step += 1) {
    for (let index = 0; index < degree; index += 1) {
      poly[index] = fieldMultiply(poly[index], root);
      if (index + 1 < degree) poly[index] ^= poly[index + 1];
    }
    root = fieldMultiply(root, 2);
  }
  return poly;
}

function errorCorrection(data, degree) {
  const generator = generatorPoly(degree);
  const remainder = new Array(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ remainder.shift();
    remainder.push(0);
    generator.forEach((coefficient, index) => {
      remainder[index] ^= fieldMultiply(coefficient, factor);
    });
  }
  return remainder;
}

function pickVersion(byteLength) {
  const spec = VERSIONS.find((entry) => byteLength <= entry.data - HEADER_BYTES);
  if (!spec) throw new RangeError(`Too long for a code: ${byteLength} bytes.`);
  return spec;
}

function dataCodewords(bytes, spec) {
  const bits = [];
  const push = (value, width) => {
    for (let bit = width - 1; bit >= 0; bit -= 1) bits.push((value >>> bit) & 1);
  };
  push(BYTE_MODE, 4);
  push(bytes.length, 8);
  bytes.forEach((byte) => push(byte, 8));
  push(0, Math.min(4, spec.data * 8 - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);
  const codewords = [];
  for (let index = 0; index < bits.length; index += 8) {
    codewords.push(Number.parseInt(bits.slice(index, index + 8).join(''), 2));
  }
  for (let pad = 0; codewords.length < spec.data; pad += 1) codewords.push(PAD_BYTES[pad % 2]);
  return codewords;
}

/** Splits the data into blocks, adds error correction to each, and interleaves them. */
function allCodewords(data, spec) {
  const blockSize = spec.data / spec.blocks;
  const blocks = Array.from({ length: spec.blocks }, (_, index) => data.slice(index * blockSize, (index + 1) * blockSize));
  const corrections = blocks.map((block) => errorCorrection(block, spec.ecPerBlock));
  const interleave = (parts, length) => Array.from({ length }, (_, index) => parts.map((part) => part[index])).flat();
  return [...interleave(blocks, blockSize), ...interleave(corrections, spec.ecPerBlock)];
}

function emptyGrid(size) {
  return Array.from({ length: size }, () => new Array(size).fill(false));
}

/** Draws everything that is not data: finders, timing lines, the alignment square, and reserved format cells. */
function drawFixedParts(size, version) {
  const dark = emptyGrid(size);
  const fixed = emptyGrid(size);
  const set = (x, y, isDark) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    dark[y][x] = isDark;
    fixed[y][x] = true;
  };
  for (let index = 0; index < size; index += 1) {
    set(index, 6, index % 2 === 0);
    set(6, index, index % 2 === 0);
  }
  for (const [centerX, centerY] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        set(centerX + dx, centerY + dy, ring !== 2 && ring !== 4);
      }
    }
  }
  if (version >= 2) {
    for (let dy = -2; dy <= 2; dy += 1) {
      for (let dx = -2; dx <= 2; dx += 1) {
        set(size - 7 + dx, size - 7 + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }
  drawFormat(set, size, 0);
  return { dark, fixed };
}

function formatBits(mask) {
  const data = (LEVEL_L << 3) | mask;
  let remainder = data;
  for (let step = 0; step < 10; step += 1) remainder = (remainder << 1) ^ ((remainder >>> 9) * FORMAT_POLY);
  return ((data << 10) | remainder) ^ FORMAT_MASK;
}

function drawFormat(set, size, bits) {
  const bit = (index) => ((bits >>> index) & 1) === 1;
  for (let index = 0; index <= 5; index += 1) set(8, index, bit(index));
  set(8, 7, bit(6));
  set(8, 8, bit(7));
  set(7, 8, bit(8));
  for (let index = 9; index < 15; index += 1) set(14 - index, 8, bit(index));
  for (let index = 0; index < 8; index += 1) set(size - 1 - index, 8, bit(index));
  for (let index = 8; index < 15; index += 1) set(8, size - 15 + index, bit(index));
  set(8, size - 8, true);
}

/** Lays the codeword bits in the zigzag the standard asks for, skipping the fixed cells. */
function placeData(dark, fixed, codewords) {
  const size = dark.length;
  const total = codewords.length * 8;
  let placed = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      for (let side = 0; side < 2; side += 1) {
        const x = right - side;
        const isUpward = ((right + 1) & 2) === 0;
        const y = isUpward ? size - 1 - step : step;
        if (fixed[y][x] || placed >= total) continue;
        dark[y][x] = ((codewords[placed >>> 3] >>> (7 - (placed & 7))) & 1) === 1;
        placed += 1;
      }
    }
  }
}

function withMask(dark, fixed, mask) {
  const size = dark.length;
  const masked = dark.map((row, y) => row.map((cell, x) => (fixed[y][x] ? cell : cell !== MASKS[mask](x, y))));
  drawFormat((x, y, isDark) => { masked[y][x] = isDark; }, size, formatBits(mask));
  return masked;
}

function runPenalty(line) {
  let penalty = 0;
  let run = 1;
  for (let index = 1; index <= line.length; index += 1) {
    if (index < line.length && line[index] === line[index - 1]) {
      run += 1;
    } else {
      if (run >= 5) penalty += run - 2;
      run = 1;
    }
  }
  const text = line.map((cell) => (cell ? '1' : '0')).join('');
  for (const pattern of ['10111010000', '00001011101']) {
    for (let at = text.indexOf(pattern); at !== -1; at = text.indexOf(pattern, at + 1)) penalty += 40;
  }
  return penalty;
}

/** The standard's score for how hard a pattern is to read: lower is better. */
function penalty(matrix) {
  const size = matrix.length;
  const columns = matrix.map((_, x) => matrix.map((row) => row[x]));
  let score = [...matrix, ...columns].reduce((sum, line) => sum + runPenalty(line), 0);
  let darkCount = 0;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const cell = matrix[y][x];
      if (cell) darkCount += 1;
      const isBlock = x + 1 < size && y + 1 < size
        && cell === matrix[y][x + 1] && cell === matrix[y + 1][x] && cell === matrix[y + 1][x + 1];
      if (isBlock) score += 3;
    }
  }
  score += Math.floor(Math.abs((darkCount * 20) / (size * size) - 10)) * 10;
  return score;
}

/**
 * @param {string} text
 * @returns {boolean[][]} rows of cells, true where the cell is dark
 */
export function qrMatrix(text) {
  const bytes = [...Buffer.from(String(text), 'utf8')];
  const spec = pickVersion(bytes.length);
  const size = 17 + spec.version * 4;
  const { dark, fixed } = drawFixedParts(size, spec.version);
  placeData(dark, fixed, allCodewords(dataCodewords(bytes, spec), spec));
  const candidates = MASKS.map((_, mask) => withMask(dark, fixed, mask));
  const scores = candidates.map(penalty);
  return candidates[scores.indexOf(Math.min(...scores))];
}

/**
 * The code as text, two rows of cells per line. Light cells are drawn as blocks,
 * so it reads correctly on a dark terminal.
 * @param {string} text
 * @returns {string}
 */
export function qrText(text) {
  const matrix = qrMatrix(text);
  const size = matrix.length;
  const isLight = (x, y) => x < 0 || y < 0 || x >= size || y >= size || !matrix[y][x];
  const lines = [];
  for (let y = -QUIET_ZONE; y < size + QUIET_ZONE; y += 2) {
    let line = '';
    for (let x = -QUIET_ZONE; x < size + QUIET_ZONE; x += 1) {
      const top = isLight(x, y);
      const bottom = isLight(x, y + 1);
      line += top && bottom ? '\u2588' : top ? '\u2580' : bottom ? '\u2584' : ' ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}
