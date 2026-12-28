import { test } from 'node:test';
import assert from 'node:assert/strict';
import { qrMatrix, qrText } from '../skills/open-loops/scripts/src/qr.js';

const FINDER = [
  '1111111',
  '1000001',
  '1011101',
  '1011101',
  '1011101',
  '1000001',
  '1111111',
];

const block = (matrix, top, left) => Array.from({ length: 7 }, (_, row) => (
  Array.from({ length: 7 }, (_, col) => (matrix[top + row][left + col] ? '1' : '0')).join('')
));

test('qrMatrix picks the smallest size that holds the text', () => {
  assert.equal(qrMatrix('hi').length, 21);
  assert.equal(qrMatrix('x'.repeat(17)).length, 21);
  assert.equal(qrMatrix('x'.repeat(18)).length, 25);
  assert.equal(qrMatrix('x'.repeat(60)).length, 33);
  assert.equal(qrMatrix('x'.repeat(134)).length, 41);
});

test('qrMatrix is square and has a finder pattern in three corners', () => {
  const matrix = qrMatrix('https://example.com/?key=abc');
  const size = matrix.length;
  assert.ok(matrix.every((row) => row.length === size));
  assert.deepEqual(block(matrix, 0, 0), FINDER);
  assert.deepEqual(block(matrix, 0, size - 7), FINDER);
  assert.deepEqual(block(matrix, size - 7, 0), FINDER);
  assert.notDeepEqual(block(matrix, size - 7, size - 7), FINDER);
});

test('qrMatrix draws the timing lines and the fixed dark module', () => {
  const matrix = qrMatrix('https://example.com/?key=abc');
  const size = matrix.length;
  for (let index = 8; index < size - 8; index += 1) {
    assert.equal(matrix[6][index], index % 2 === 0);
    assert.equal(matrix[index][6], index % 2 === 0);
  }
  assert.equal(matrix[size - 8][8], true);
});

test('qrMatrix gives the same code for the same text and a different one for different text', () => {
  assert.deepEqual(qrMatrix('same'), qrMatrix('same'));
  assert.notDeepEqual(qrMatrix('same'), qrMatrix('else'));
});

test('qrMatrix refuses text that is too long for a code a phone can read from a terminal', () => {
  assert.throws(() => qrMatrix('x'.repeat(135)), RangeError);
});

test('qrText draws two rows of the code per line with a margin all round', () => {
  const lines = qrText('hi').split('\n');
  assert.equal(lines.length, Math.ceil((21 + 4) / 2));
  assert.ok(lines.every((line) => line.length === 21 + 4));
  assert.ok(lines.every((line) => /^[ \u2580\u2584\u2588]+$/.test(line)));
});
