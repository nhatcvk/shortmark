import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXIT } from '../src/errors.mjs';
import { findText, matchText } from '../src/ocr.mjs';
import { fakeOcr } from './helpers.mjs';

const boxOf = (match) => [match.box.x, match.box.y, match.box.w, match.box.h].map(Math.round);

test('a whole-line match wins over lines that merely contain the text', () => {
  const match = findText(fakeOcr, 'All Customers');
  assert.deepEqual(boxOf(match), [100, 100, 130, 16]);
  assert.equal(match.kind, 'exact');
});

test('matching ignores case', () => {
  assert.deepEqual(boxOf(findText(fakeOcr, 'save CHANGES')), [600, 500, 120, 20]);
});

test('a phrase inside a longer line is boxed by its own words only', () => {
  const match = findText(fakeOcr, 'Read Only');
  assert.equal(match.kind, 'contains');
  assert.ok(match.box.x > 250, `expected the box to start at "Read", got x=${match.box.x}`);
  assert.equal(Math.round(match.box.x + match.box.w), 350);
});

test('text that appears twice is an error that lists every place', () => {
  assert.throws(
    () => findText(fakeOcr, 'Customers'),
    (error) => {
      assert.equal(error.exit, EXIT.TARGET);
      assert.match(error.message, /matches 2 places/);
      assert.match(error.hint, /nth 1: \[100, 20, 120, 20\]/);
      assert.match(error.hint, /nth 2: \[10, 400, 64, 14\]/);
      return true;
    },
  );
});

test('nth picks in reading order, near picks the closest, within filters', () => {
  assert.deepEqual(boxOf(findText(fakeOcr, 'Edit', { nth: 2 })), [700, 140, 28, 14]);
  assert.deepEqual(boxOf(findText(fakeOcr, 'Edit', { near: [710, 190] })), [700, 180, 28, 14]);
  assert.deepEqual(boxOf(findText(fakeOcr, 'Customers', { within: { x: 0, y: 300, w: 200, h: 200 } })), [10, 400, 64, 14]);
  assert.throws(() => findText(fakeOcr, 'Edit', { nth: 9 }), /nth=9 but "Edit" matched 3/);
});

test('match "exact" refuses partial lines', () => {
  assert.equal(matchText(fakeOcr, 'Read Only', { match: 'exact' }).length, 0);
  assert.equal(matchText(fakeOcr, 'Customers', { match: 'exact' }).length, 2);
});

test('I/l confusion still matches, flagged as fuzzy', () => {
  const match = findText(fakeOcr, 'Reset API Key Settings');
  assert.equal(match.kind, 'fuzzy');
  assert.deepEqual(boxOf(match), [300, 200, 260, 16]);
});

test('missing text names the closest candidates', () => {
  assert.throws(
    () => findText(fakeOcr, 'Save change now'),
    (error) => {
      assert.equal(error.exit, EXIT.TARGET);
      assert.match(error.hint, /"Save changes" at \[600, 500, 120, 20\]/);
      return true;
    },
  );
});

const word = (t, x, y, w, h, space = false) => ({ t, space, box: [x, y, w, h] });
const lineOf = (text, x, y, w, h) => ({ text, conf: 1, box: [x, y, w, h], tokens: [word(text, x, y, w, h)] });

test('a phrase that OCR split over two lines is found as one box', () => {
  const ocr = {
    lines: [
      // A button label that wraps.
      lineOf('Save and', 100, 100, 80, 16),
      lineOf('continue', 104, 120, 72, 16),
      // One row read as two runs because of a wide gap.
      lineOf('Order', 400, 300, 50, 16),
      lineOf('#1042', 462, 300, 52, 16),
      // Far apart: never joined.
      lineOf('Save and', 100, 400, 80, 16),
      lineOf('exit', 100, 480, 30, 16),
    ],
  };
  assert.deepEqual(boxOf(findText(ocr, 'Save and continue')), [100, 100, 80, 36]);
  assert.deepEqual(boxOf(findText(ocr, 'Order #1042')), [400, 300, 114, 16]);
  assert.equal(matchText(ocr, 'Save and exit').length, 0);
  // A phrase that fits inside one line is not reported a second time by the joined pair.
  assert.equal(matchText(ocr, 'continue').length, 1);
});

test('width variants, the dong sign and missing diacritics still match', () => {
  const ocr = {
    lines: [
      lineOf('\uFF21\uFF22\uFF23\uFF11\uFF12\uFF13', 10, 10, 120, 20), // full-width ABC123
      lineOf('475.000\u20AB', 10, 50, 90, 20),
      lineOf('Thanh to\u00E1n', 10, 90, 100, 20),
    ],
  };
  assert.deepEqual(boxOf(findText(ocr, 'ABC123')), [10, 10, 120, 20]);
  assert.deepEqual(boxOf(findText(ocr, '475.000\u0111')), [10, 50, 90, 20]);
  const plain = findText(ocr, 'Thanh toan');
  assert.deepEqual(boxOf(plain), [10, 90, 100, 20]);
  assert.equal(plain.kind, 'fuzzy', 'a match that ignores accents is flagged');
});
