import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ShotmarkError, EXIT, targetError, usageError } from './errors.mjs';
import { unionBoxes } from './geometry.mjs';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const HELPER_SOURCE = path.join(PACKAGE_ROOT, 'native', 'ocr-vision.swift');
const NO_OCR_HINT =
  'text targets need OCR. Give pixel coordinates instead: run `shotmark grid <image>` and read them off the rulers.';

const cacheDirs = () => [path.join(PACKAGE_ROOT, '.cache'), path.join(os.tmpdir(), 'shotmark')];

function helperCandidates() {
  const tag = createHash('sha1').update(fs.readFileSync(HELPER_SOURCE)).digest('hex').slice(0, 10);
  return cacheDirs().map((dir) => path.join(dir, `shotmark-ocr-${tag}`));
}

export function ocrStatus() {
  if (process.platform !== 'darwin') {
    return { supported: false, built: false, reason: `OCR uses Apple Vision; platform is ${process.platform}` };
  }
  const binary = helperCandidates().find((candidate) => fs.existsSync(candidate));
  return { supported: true, built: Boolean(binary), binary: binary ?? null };
}

/** Compile the Vision helper once; the binary name carries the source hash, so edits rebuild. */
export function ensureOcrHelper() {
  const status = ocrStatus();
  if (!status.supported) throw new ShotmarkError(status.reason, { exit: EXIT.FAIL, hint: NO_OCR_HINT });
  if (status.built) return status.binary;

  let lastError;
  for (const output of helperCandidates()) {
    try {
      fs.mkdirSync(path.dirname(output), { recursive: true });
      execFileSync('swiftc', ['-O', '-swift-version', '5', HELPER_SOURCE, '-o', output], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return output;
    } catch (error) {
      lastError = error;
    }
  }
  const detail = lastError?.stderr?.toString().trim().split('\n').slice(-3).join('\n') || lastError?.message;
  throw new ShotmarkError(`could not build the OCR helper: ${detail}`, {
    hint: `needs the Xcode command line tools (xcode-select --install). Build it once with \`shotmark doctor --build\`. Otherwise: ${NO_OCR_HINT}`,
  });
}

/**
 * @returns {{ engine: string, width: number, height: number,
 *   lines: { text: string, conf: number, box: number[], tokens: { t: string, space: boolean, box: number[] }[] }[] }}
 */
export function runOcr(imagePath, { lang } = {}) {
  const languages = lang ? [].concat(lang).join(',') : '';
  // The helper's own source is part of the key, so a better helper is not masked by old results.
  const digest = createHash('sha1')
    .update(fs.readFileSync(imagePath))
    .update(`|${languages}|`)
    .update(fs.readFileSync(HELPER_SOURCE))
    .digest('hex');

  for (const dir of cacheDirs()) {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, `ocr-${digest}.json`), 'utf8'));
    } catch {
      // not cached here
    }
  }

  const helper = ensureOcrHelper();
  let stdout;
  try {
    stdout = execFileSync(helper, languages ? [imagePath, '--lang', languages] : [imagePath], {
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw new ShotmarkError(`OCR failed: ${error.stderr?.toString().trim() || error.message}`, { hint: NO_OCR_HINT });
  }
  const result = JSON.parse(stdout.toString('utf8'));

  for (const dir of cacheDirs()) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `ocr-${digest}.json`), JSON.stringify(result));
      break;
    } catch {
      // read-only location; try the next one
    }
  }
  return result;
}

const toBox = ([x, y, w, h]) => ({ x, y, w, h });

// NFKC so full-width forms equal their plain ones ("（GMT＋９）" is "(GMT+9)"); OCR reads the dong sign as the letter.
const normalize = (text, caseSensitive) => {
  const plain = text.normalize('NFKC').replace(/₫/g, 'đ');
  return caseSensitive ? plain : plain.toLowerCase();
};

// What OCR gets wrong in UI fonts: I/l/1/| and O/0, quote and dash styles, and accents
// (dropped, or the wrong one). Applied only when nothing matched as typed.
const fold = (text) =>
  text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/g, 'd')
    .replace(/[il1|!]/g, 'l')
    .replace(/[o0]/g, 'o')
    .replace(/[‐-―−]/g, '-')
    .replace(/[‘’“”'"`]/g, '');

/** Flatten a line's tokens into one string, remembering which token each character came from. */
function indexLine(line, transform, keepSpaces) {
  let text = '';
  const owner = [];
  line.tokens.forEach((token, index) => {
    if (keepSpaces && token.space && text) {
      text += ' ';
      owner.push(-1);
    }
    const piece = transform(token.t);
    text += piece;
    for (let i = 0; i < piece.length; i++) owner.push(index);
  });
  return { text, owner };
}

function occurrences(haystack, needle) {
  const found = [];
  if (!needle) return found;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) found.push(at);
  return found;
}

function spanMatch(line, lineIndex, indexed, start, length, extra) {
  const tokens = new Set();
  for (let i = start; i < start + length; i++) if (indexed.owner[i] >= 0) tokens.add(indexed.owner[i]);
  const picked = [...tokens].sort((a, b) => a - b);
  const whole = picked.length === line.tokens.length;
  const box = whole ? toBox(line.box) : unionBoxes(picked.map((i) => toBox(line.tokens[i].box)));
  return { box, line: line.text, lineIndex, conf: line.conf, ...extra };
}

/**
 * OCR returns one "line" per run of text it sees, which is not always what a person
 * would call a line: a label that wraps is two of them, and a row with a wide gap or
 * an odd glyph in it can be split in two. Pair up neighbours (and chains of three) so
 * a phrase that spans the break can still be found.
 */
function joinedLines(lines) {
  const next = lines.map((a, i) => {
    const candidates = [];
    lines.forEach((b, j) => {
      if (i === j) return;
      const [ax, ay, aw, ah] = a.box;
      const [bx, by, bw, bh] = b.box;
      const height = Math.min(ah, bh);
      if (Math.max(ah, bh) > height * 1.6) return;
      const overlapY = Math.min(ay + ah, by + bh) - Math.max(ay, by);
      const overlapX = Math.min(ax + aw, bx + bw) - Math.max(ax, bx);
      const sameRow = overlapY > height * 0.5 && bx >= ax + aw - height * 0.3 && bx - (ax + aw) <= height * 1.5;
      const wrapped = by > ay && by - (ay + ah) <= height * 0.9 && by + bh > ay + ah && overlapX > 0;
      if (sameRow) candidates.push({ j, distance: bx - (ax + aw) });
      else if (wrapped) candidates.push({ j, distance: height * 2 + (by - (ay + ah)) });
    });
    return candidates.sort((p, q) => p.distance - q.distance)[0]?.j;
  });

  const chain = (indices) => {
    const parts = indices.map((i) => lines[i]);
    const tokens = [];
    const part = [];
    parts.forEach((line, n) =>
      line.tokens.forEach((token, t) => {
        tokens.push(n > 0 && t === 0 ? { ...token, space: true } : token);
        part.push(n);
      }),
    );
    const boxes = parts.map((line) => toBox(line.box));
    const u = unionBoxes(boxes);
    return {
      text: parts.map((line) => line.text).join(' '),
      conf: Math.min(...parts.map((line) => line.conf ?? 1)),
      box: [u.x, u.y, u.w, u.h],
      tokens,
      part,
      parts: parts.length,
    };
  };
  const joined = [];
  next.forEach((j, i) => {
    if (j === undefined) return;
    joined.push(chain([i, j]));
    const k = next[j];
    if (k !== undefined && k !== i) joined.push(chain([i, j, k]));
  });
  return joined;
}

/** Every place `query` appears, best kind of match first: exact line, whole words, substring, fuzzy. */
export function matchText(ocr, query, { match = 'contains', caseSensitive = false } = {}) {
  const transform = (text) => normalize(text, caseSensitive);
  const needle = transform(query).replace(/\s+/g, ' ').trim();
  if (!needle) throw usageError('target text is empty');
  const loose = (text) => fold(transform(text)).replace(/\s+/g, '');
  const looseNeedle = loose(query);

  // A match in a joined line only counts if it really spans the break; otherwise the single line already has it.
  const spansAll = (line, indexed, at, length) => {
    if (!line.parts) return true;
    const seen = new Set();
    for (let i = at; i < at + length; i++) if (indexed.owner[i] >= 0) seen.add(line.part[indexed.owner[i]]);
    return seen.size === line.parts;
  };

  const asTyped = (lines) => {
    const exact = [];
    const words = [];
    const partial = [];
    lines.forEach((line, lineIndex) => {
      const indexed = indexLine(line, transform, true);
      if (indexed.text === needle) {
        exact.push(spanMatch(line, lineIndex, indexed, 0, indexed.text.length, { kind: 'exact' }));
        return;
      }
      if (match === 'exact') return;
      for (const at of occurrences(indexed.text, needle)) {
        if (!spansAll(line, indexed, at, needle.length)) continue;
        const end = at + needle.length;
        const startsWord = at === 0 || indexed.owner[at - 1] !== indexed.owner[at];
        const endsWord = end === indexed.text.length || indexed.owner[end] !== indexed.owner[end - 1];
        const target = startsWord && endsWord ? words : partial;
        target.push(spanMatch(line, lineIndex, indexed, at, needle.length, { kind: 'contains' }));
      }
    });
    return [exact, words, partial].find((tier) => tier.length) ?? [];
  };
  const loosely = (lines) => {
    const fuzzy = [];
    lines.forEach((line, lineIndex) => {
      const indexed = indexLine(line, loose, false);
      if (match === 'exact') {
        if (indexed.text === looseNeedle) {
          fuzzy.push(spanMatch(line, lineIndex, indexed, 0, indexed.text.length, { kind: 'fuzzy' }));
        }
        return;
      }
      for (const at of occurrences(indexed.text, looseNeedle)) {
        if (!spansAll(line, indexed, at, looseNeedle.length)) continue;
        fuzzy.push(spanMatch(line, lineIndex, indexed, at, looseNeedle.length, { kind: 'fuzzy' }));
      }
    });
    return fuzzy;
  };

  let joined;
  const acrossLines = () => (joined ??= joinedLines(ocr.lines));
  for (const attempt of [() => asTyped(ocr.lines), () => asTyped(acrossLines()), () => loosely(ocr.lines), () => loosely(acrossLines())]) {
    const found = attempt();
    if (found.length) return dedupe(found);
  }
  return [];
}

/** A chain of three lines contains its pairs: keep one match per place. */
function dedupe(matches) {
  const seen = new Set();
  return matches.filter((m) => {
    const key = [m.box.x, m.box.y, m.box.w, m.box.h].map(Math.round).join();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function bigrams(text) {
  const grams = new Map();
  for (let i = 0; i < text.length - 1; i++) {
    const gram = text.slice(i, i + 2);
    grams.set(gram, (grams.get(gram) ?? 0) + 1);
  }
  return grams;
}

/** Lines that look most like `query`, for the "not found" message. */
export function similarLines(ocr, query, limit = 5) {
  const needle = bigrams(fold(query).replace(/\s+/g, ''));
  const needleSize = [...needle.values()].reduce((a, b) => a + b, 0);
  return ocr.lines
    .map((line) => {
      const grams = bigrams(fold(line.text).replace(/\s+/g, ''));
      const size = [...grams.values()].reduce((a, b) => a + b, 0);
      let shared = 0;
      for (const [gram, count] of needle) shared += Math.min(count, grams.get(gram) ?? 0);
      return { line, score: needleSize + size ? (2 * shared) / (needleSize + size) : 0 };
    })
    .filter((entry) => entry.score > 0.3)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.line);
}

const describe = (box) => `[${[box.x, box.y, box.w, box.h].map(Math.round).join(', ')}]`;
const centre = (box) => [box.x + box.w / 2, box.y + box.h / 2];

/**
 * Resolve `query` to exactly one box. Several matches without `nth` or `near`
 * is an error rather than a guess: a box around the wrong menu item is worse
 * than no box.
 */
export function findText(ocr, query, { match, caseSensitive, nth, near, within } = {}, where = 'target') {
  let matches = matchText(ocr, query, { match, caseSensitive });
  if (within) {
    matches = matches.filter((m) => {
      const [cx, cy] = centre(m.box);
      return cx >= within.x && cx <= within.x + within.w && cy >= within.y && cy <= within.y + within.h;
    });
  }
  if (!matches.length) {
    const similar = similarLines(ocr, query);
    const listing = similar.length
      ? `closest text on the image:\n${similar.map((l) => `  ${JSON.stringify(l.text)} at ${describe(toBox(l.box))}`).join('\n')}`
      : 'run `shotmark locate <image>` to list every text the OCR can see';
    throw targetError(`${where}: no text matching ${JSON.stringify(query)}${within ? ' inside "within"' : ''}`, listing);
  }

  matches.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  if (nth !== undefined) {
    if (!Number.isInteger(nth) || nth < 1 || nth > matches.length) {
      throw targetError(`${where}: nth=${nth} but ${JSON.stringify(query)} matched ${matches.length} time(s)`);
    }
    return matches[nth - 1];
  }
  if (near) {
    const distance = (m) => Math.hypot(centre(m.box)[0] - near[0], centre(m.box)[1] - near[1]);
    return matches.reduce((best, m) => (distance(m) < distance(best) ? m : best));
  }
  if (matches.length > 1) {
    const listing = matches
      .map((m, i) => `  nth ${i + 1}: ${describe(m.box)} in ${JSON.stringify(m.line)}`)
      .join('\n');
    throw targetError(
      `${where}: ${JSON.stringify(query)} matches ${matches.length} places`,
      `pick one with "nth", "near": [x, y] or "within": [x, y, w, h]:\n${listing}`,
    );
  }
  return matches[0];
}
