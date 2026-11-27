import fs from 'node:fs';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { PALETTE, contrastOn, luminance, parseColor, withAlpha } from './colors.mjs';
import { EXIT, ShotmarkError, checkKeys, ioError, targetError, usageError } from './errors.mjs';
import {
  ANCHORS,
  anchorPoint,
  boxCenter,
  boxFromAnchor,
  boxInside,
  clamp,
  edgePoint,
  expandBox,
  intersectionArea,
  normalizeBox,
  roundBox,
  roundPoint,
  segmentHitsBox,
  unionBoxes,
} from './geometry.mjs';
import { findText, ocrStatus, runOcr } from './ocr.mjs';
import { drawTextBlock, layoutText } from './text.mjs';

const COMMON_KEYS = ['type', 'id', 'color', 'opacity', 'note'];
const BOX_KEYS = ['target', 'box', 'x', 'y', 'w', 'h', 'width', 'height', 'padding'];
const LABEL_KEYS = ['fontSize', 'bold', 'italic', 'font', 'background', 'textColor', 'halo', 'maxWidth', 'align'];
const TYPE_KEYS = {
  rect: [...BOX_KEYS, 'strokeWidth', 'radius', 'fill', 'dash'],
  ellipse: [...BOX_KEYS, 'strokeWidth', 'fill', 'dash'],
  line: ['from', 'to', 'strokeWidth', 'dash', 'gap'],
  arrow: ['from', 'to', 'strokeWidth', 'dash', 'gap', 'head', 'curve'],
  text: ['text', 'at', 'anchor', 'radius', ...LABEL_KEYS],
  callout: [
    'text',
    ...BOX_KEYS,
    'shape',
    'side',
    'distance',
    'labelAt',
    'strokeWidth',
    'radius',
    'fill',
    'dash',
    'head',
    'curve',
    ...LABEL_KEYS,
  ],
  step: ['n', 'at', ...BOX_KEYS, 'anchor', 'size', 'textColor'],
  highlight: [...BOX_KEYS, 'radius'],
  blur: [...BOX_KEYS, 'strength'],
  pixelate: [...BOX_KEYS, 'size'],
  redact: [...BOX_KEYS, 'radius'],
  spotlight: [...BOX_KEYS, 'radius'],
};
const TARGET_KEYS = ['text', 'ref', 'box', 'union', 'match', 'nth', 'near', 'within', 'caseSensitive', 'fit'];
const POINT_KEYS = [...TARGET_KEYS, 'anchor', 'offset'];

// Draw order is by layer, then by position in the spec: pixel edits can never
// smear a stroke, and labels always sit on top of shapes.
const LAYER = {
  redact: 0,
  blur: 0,
  pixelate: 0,
  highlight: 1,
  spotlight: 2,
  rect: 3,
  ellipse: 3,
  line: 3,
  arrow: 3,
  callout: 3,
  text: 4,
  step: 4,
};

const SIDES = ['right', 'bottom-right', 'top-right', 'bottom', 'top', 'left', 'bottom-left', 'top-left'];
const HEADS = ['end', 'start', 'both', 'none'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function number(value, where, { min = -Infinity, max = Infinity } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    const range =
      min > -Infinity && max < Infinity ? ` between ${min} and ${max}` : min > -Infinity ? ` >= ${min}` : '';
    throw usageError(`${where}: expected a number${range}, got ${JSON.stringify(value)}`);
  }
  return value;
}

function oneOf(value, options, where) {
  if (!options.includes(value)) {
    throw usageError(`${where}: expected one of ${options.map((o) => `"${o}"`).join(', ')}, got ${JSON.stringify(value)}`);
  }
  return value;
}

function normalizeSpec(raw) {
  const spec = Array.isArray(raw) ? { annotations: raw } : raw;
  if (!isObject(spec)) throw usageError('spec: expected a JSON object, or an array of annotations');
  checkKeys(spec, ['annotations', 'scale', 'style', 'crop', 'ocr', 'note'], 'spec');
  const annotations = spec.annotations ?? [];
  if (!Array.isArray(annotations)) throw usageError('spec.annotations: expected an array');
  if (spec.style !== undefined) {
    if (!isObject(spec.style)) throw usageError('spec.style: expected an object');
    checkKeys(spec.style, ['color', 'strokeWidth', 'fontSize', 'font', 'halo', 'shadow'], 'spec.style');
  }
  if (spec.ocr !== undefined) {
    if (!isObject(spec.ocr)) throw usageError('spec.ocr: expected an object');
    checkKeys(spec.ocr, ['lang'], 'spec.ocr');
  }

  const ids = new Set();
  annotations.forEach((annotation, index) => {
    const where = `annotations[${index}]`;
    if (!isObject(annotation)) throw usageError(`${where}: expected an object`);
    if (!Object.hasOwn(TYPE_KEYS, annotation.type)) {
      throw usageError(
        `${where}.type: ${annotation.type === undefined ? 'missing' : `unknown type ${JSON.stringify(annotation.type)}`}`,
        `types: ${Object.keys(TYPE_KEYS).join(', ')}`,
      );
    }
    checkKeys(annotation, [...COMMON_KEYS, ...TYPE_KEYS[annotation.type]], `${where} (${annotation.type})`);
    if (annotation.id !== undefined) {
      if (typeof annotation.id !== 'string' || !annotation.id) throw usageError(`${where}.id: expected a non-empty string`);
      if (ids.has(annotation.id)) throw usageError(`${where}.id: "${annotation.id}" is used twice`);
      ids.add(annotation.id);
    }
  });
  return { ...spec, annotations };
}

/** Mean luminance and edge density of any region, from a thumbnail and two summed-area tables. */
export function buildImageStats(image, width, height) {
  const factor = Math.min(1, 480 / Math.max(width, height));
  const w = Math.max(2, Math.round(width * factor));
  const h = Math.max(2, Math.round(height * factor));
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(image, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);

  const lum = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    lum[i] = 0.2126 * data[i * 4] + 0.7152 * data[i * 4 + 1] + 0.0722 * data[i * 4 + 2];
  }
  const stride = w + 1;
  const lumSum = new Float64Array(stride * (h + 1));
  const edgeSum = new Float64Array(stride * (h + 1));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const edge = Math.abs(lum[i] - lum[x > 0 ? i - 1 : i]) + Math.abs(lum[i] - lum[y > 0 ? i - w : i]);
      const at = (y + 1) * stride + x + 1;
      lumSum[at] = lum[i] + lumSum[at - 1] + lumSum[at - stride] - lumSum[at - stride - 1];
      edgeSum[at] = edge + edgeSum[at - 1] + edgeSum[at - stride] - edgeSum[at - stride - 1];
    }
  }
  const mean = (table, box) => {
    const x1 = clamp(Math.floor(box.x * factor), 0, w - 1);
    const y1 = clamp(Math.floor(box.y * factor), 0, h - 1);
    const x2 = clamp(Math.ceil((box.x + box.w) * factor), x1 + 1, w);
    const y2 = clamp(Math.ceil((box.y + box.h) * factor), y1 + 1, h);
    const total = table[y2 * stride + x2] - table[y1 * stride + x2] - table[y2 * stride + x1] + table[y1 * stride + x1];
    return total / ((x2 - x1) * (y2 - y1));
  };
  return {
    /** 0 (black) .. 1 (white) */
    luminance: (box) => mean(lumSum, box) / 255,
    /** 0 (flat) .. 1 (dense text or detail) */
    busyness: (box) => Math.min(1, mean(edgeSum, box) / 14),
  };
}

class Scene {
  constructor(image, spec, { imagePath, ocr }) {
    this.image = image;
    this.W = image.width;
    this.H = image.height;
    this.spec = spec;
    this.imagePath = imagePath;
    this.ocrResult = ocr ?? null;
    this.warnings = [];
    this.scale = spec.scale === undefined ? 1 : number(spec.scale, 'spec.scale', { min: 0.01, max: 100 });
    this.k = this.uiScale();
    this.measure = createCanvas(4, 4).getContext('2d');
    this.stats = buildImageStats(image, this.W, this.H);
    this.base = createCanvas(this.W, this.H).getContext('2d');
    this.base.drawImage(image, 0, 0);

    const style = spec.style ?? {};
    this.style = {
      color: parseColor(style.color ?? 'red', 'spec.style.color').css,
      strokeWidth:
        style.strokeWidth === undefined
          ? Math.max(2, Math.round(3 * this.k))
          : number(style.strokeWidth, 'spec.style.strokeWidth', { min: 0.5 }) * this.scale,
      fontSize:
        style.fontSize === undefined
          ? Math.round(20 * this.k)
          : number(style.fontSize, 'spec.style.fontSize', { min: 4 }) * this.scale,
      fontSizeGiven: style.fontSize !== undefined,
      font: style.font,
      halo: style.halo ?? true,
      shadow: style.shadow ?? false,
    };

    this.items = spec.annotations.map((annotation, index) => ({
      annotation,
      where: `annotations[${index}]`,
      resolved: null,
      resolving: false,
    }));
  }

  warn(message) {
    this.warnings.push(message);
  }

  /**
   * How big marks should be. They must stay visible when the picture is shown at
   * document width (so they grow with the image) and they must suit the interface in
   * it (so they grow with its text): a phone screenshot is narrow in pixels but drawn
   * at 3x, and a crop of a retina capture is small but still 2x.
   */
  /**
   * OCR, when it can be had for free: already run, injected, or the helper already built.
   * Layout uses it to keep marks off text, but never builds the helper just for that.
   */
  get passiveOcr() {
    if (this.passive === undefined) {
      this.passive = null;
      if (this.ocrResult || ocrStatus().built) {
        try {
          this.passive = this.ocr;
        } catch {
          // OCR is unavailable here; layout falls back to what the pixels show.
        }
      }
    }
    return this.passive;
  }

  /** Where the picture's own words are, as boxes. Empty when there is no OCR to ask. */
  get wordBoxes() {
    this.words ??= (this.passiveOcr?.lines ?? []).flatMap((line) =>
      (line.tokens.length ? line.tokens : [line]).map((token) => ({ x: token.box[0], y: token.box[1], w: token.box[2], h: token.box[3] })),
    );
    return this.words;
  }

  /** Share of a box that lies on the picture's own text. */
  textUnder(box) {
    let covered = 0;
    for (const word of this.wordBoxes) covered += intersectionArea(box, word);
    return covered / (box.w * box.h);
  }

  uiScale() {
    const byWidth = this.W / 1400;
    let byText = 0;
    const ocr = this.passiveOcr;
    if (ocr) {
      {
        const heights = [];
        for (const line of ocr.lines) {
          const length = line.text.trim().length;
          if (length >= 3) for (let i = 0; i < length; i++) heights.push(line.box[3]);
        }
        if (ocr.lines.length >= 5 && heights.length) {
          heights.sort((a, b) => a - b);
          // Body text in a 1x interface is 13-14 px, which OCR boxes at about 17 px.
          byText = heights[Math.floor(heights.length / 2)] / 17;
        }
      }
    }
    const roomy = Math.max(1, this.W / 420); // a label must still fit across a narrow picture
    return clamp(Math.min(Math.max(byWidth, byText), roomy), 1, 4);
  }

  // ---- lengths ---------------------------------------------------------

  /** A coordinate or extent along an axis: a number in spec pixels, or "50%" of the image. */
  along(value, axis, where) {
    if (typeof value === 'string') {
      const match = /^(-?\d+(?:\.\d+)?)%$/.exec(value.trim());
      if (!match) throw usageError(`${where}: expected a number or a percentage like "50%", got ${JSON.stringify(value)}`);
      return (Number(match[1]) / 100) * (axis === 'x' ? this.W : this.H);
    }
    return number(value, where) * this.scale;
  }

  size(value, where, limits = { min: 0 }) {
    return number(value, where, limits) * this.scale;
  }

  point(value, where) {
    if (!Array.isArray(value) || value.length !== 2) {
      throw usageError(`${where}: expected [x, y], got ${JSON.stringify(value)}`);
    }
    return [this.along(value[0], 'x', `${where}[0]`), this.along(value[1], 'y', `${where}[1]`)];
  }

  boxFromArray(value, where) {
    if (!Array.isArray(value) || value.length !== 4) {
      throw usageError(`${where}: expected [x, y, w, h], got ${JSON.stringify(value)}`);
    }
    const box = normalizeBox({
      x: this.along(value[0], 'x', `${where}[0]`),
      y: this.along(value[1], 'y', `${where}[1]`),
      w: this.along(value[2], 'x', `${where}[2]`),
      h: this.along(value[3], 'y', `${where}[3]`),
    });
    if (box.w === 0 || box.h === 0) throw usageError(`${where}: width and height must not be 0`);
    return box;
  }

  // ---- targets ---------------------------------------------------------

  get ocr() {
    this.ocrResult ??= runOcr(this.imagePath, { lang: this.spec.ocr?.lang });
    return this.ocrResult;
  }

  /**
   * Turn any "where is it" value into a box.
   * `kind` is "box" for literal coordinates and "text" / "ref" / "union" otherwise;
   * `outset` is how far a referenced shape's stroke extends past its box.
   */
  resolveTarget(target, where, allowed = TARGET_KEYS) {
    const found = this.locateTarget(target, where, allowed);
    if (!isObject(target) || target.fit === undefined) return found;
    const mode = oneOf(target.fit, ['control', 'container'], `${where}.fit`);
    const fitted = this.fitControl(expandBox(found.box, found.outset), where, mode);
    return fitted ? { box: fitted, kind: 'control', outset: 0 } : found;
  }

  locateTarget(target, where, allowed) {
    if (Array.isArray(target)) return { box: this.boxFromArray(target, where), kind: 'box', outset: 0 };
    const spec = typeof target === 'string' ? { text: target } : target;
    if (!isObject(spec)) {
      throw usageError(
        `${where}: expected [x, y, w, h], a text string, or an object with "text", "ref", "box" or "union"`,
      );
    }
    checkKeys(spec, allowed, where);
    const sources = ['text', 'ref', 'box', 'union'].filter((key) => spec[key] !== undefined);
    if (sources.length !== 1) {
      throw usageError(`${where}: give exactly one of "text", "ref", "box", "union" (got ${sources.length})`);
    }

    if (spec.box !== undefined) return { box: this.boxFromArray(spec.box, `${where}.box`), kind: 'box', outset: 0 };

    if (spec.ref !== undefined) {
      const index = this.items.findIndex((item) => item.annotation.id === spec.ref);
      if (index === -1) {
        const ids = this.items.map((item) => item.annotation.id).filter(Boolean);
        throw usageError(
          `${where}.ref: no annotation has id ${JSON.stringify(spec.ref)}`,
          ids.length ? `ids in this spec: ${ids.join(', ')}` : 'no annotation in this spec has an "id"',
        );
      }
      const referenced = this.resolveItem(index);
      return { box: referenced.refBox, kind: 'ref', outset: referenced.outset ?? 0, shape: referenced.shape };
    }

    if (spec.union !== undefined) {
      if (!Array.isArray(spec.union) || !spec.union.length) throw usageError(`${where}.union: expected a non-empty array`);
      const parts = spec.union.map((part, i) => this.resolveTarget(part, `${where}.union[${i}]`));
      const heights = parts.map((part) => part.textHeight).filter(Boolean);
      return {
        box: unionBoxes(parts.map((part) => expandBox(part.box, part.outset))),
        kind: 'union',
        outset: 0,
        textHeight: heights.length ? Math.min(...heights) : undefined,
      };
    }

    const queries = [].concat(spec.text);
    if (!queries.length || queries.some((q) => typeof q !== 'string' || !q.trim())) {
      throw usageError(`${where}.text: expected a non-empty string, or an array of them`);
    }
    if (spec.match !== undefined) oneOf(spec.match, ['contains', 'exact'], `${where}.match`);
    const options = {
      match: spec.match,
      caseSensitive: spec.caseSensitive,
      nth: spec.nth,
      near: spec.near === undefined ? undefined : this.point(spec.near, `${where}.near`),
      within: spec.within === undefined ? undefined : this.boxFromArray(spec.within, `${where}.within`),
    };
    const matches = queries.map((query) => {
      const match = findText(this.ocr, query, options, where);
      if (match.kind === 'fuzzy') {
        this.warn(`${where}: ${JSON.stringify(query)} was matched loosely to ${JSON.stringify(match.line)} - check the output`);
      }
      return match;
    });
    const boxes = matches.map((match) => this.inkBox(match.box));
    const box = unionBoxes(boxes);
    return {
      box,
      kind: 'text',
      outset: 0,
      textHeight: Math.min(...boxes.map((part) => part.h)),
      room: this.roomBeside(box),
    };
  }

  /** How far it is from a text box to the nearest other word on its own row, on each side. */
  roomBeside(box) {
    const room = { left: Infinity, right: Infinity, above: Infinity, below: Infinity };
    for (const word of this.wordBoxes) {
      if (intersectionArea(word, box) > word.w * word.h * 0.3) continue;
      if (Math.min(box.x + box.w, word.x + word.w) - Math.max(box.x, word.x) > 0) {
        // The line above or below: in a terminal or a table the rows are close together.
        const over = word.y + word.h / 2 < box.y && box.y - (word.y + word.h) < box.h;
        const under = word.y + word.h / 2 > box.y + box.h && word.y - (box.y + box.h) < box.h;
        if (over || under) {
          const ink = this.inkBox(word);
          if (over) room.above = Math.min(room.above, box.y - (ink.y + ink.h));
          else room.below = Math.min(room.below, ink.y - (box.y + box.h));
        }
      }
      if (Math.min(box.y + box.h, word.y + word.h) - Math.max(box.y, word.y) < Math.min(box.h, word.h) * 0.5) continue;
      const centre = word.x + word.w / 2;
      const before = centre < box.x && box.x - (word.x + word.w) < box.h * 2;
      const after = centre > box.x + box.w && word.x - (box.x + box.w) < box.h * 2;
      if (!before && !after) continue;
      const ink = this.inkBox(word); // OCR boxes are loose; the gap that shows is between the glyphs
      if (before) room.left = Math.min(room.left, box.x - (ink.x + ink.w));
      else room.right = Math.min(room.right, ink.x - (box.x + box.w));
    }
    return room;
  }

  // ---- reading the picture ---------------------------------------------

  /** Pixels of a region of the untouched image. */
  /** Luminance of every pixel at full size, read once: thin borders vanish from the thumbnail statistics. */
  get luminance() {
    if (!this.lum) {
      const { data } = this.base.getImageData(0, 0, this.W, this.H);
      this.lum = new Uint8Array(this.W * this.H);
      for (let i = 0; i < this.lum.length; i++) {
        this.lum[i] = (data[i * 4] * 54 + data[i * 4 + 1] * 183 + data[i * 4 + 2] * 19) >> 8;
      }
    }
    return this.lum;
  }

  /**
   * How many edges a straight line crosses - a button border, a rule, a row of text.
   * An arrow drawn across them looks like it belongs to whatever it runs over.
   */
  crossings(from, to) {
    const lum = this.luminance;
    const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const skip = 3;
    const quiet = Math.max(4, Math.round(3 * this.k)); // one border is one crossing, however thick
    let count = 0;
    let last = -Infinity;
    let previous = null;
    for (let d = skip; d <= length - skip; d++) {
      const x = clamp(Math.round(from[0] + ((to[0] - from[0]) * d) / length), 0, this.W - 1);
      const y = clamp(Math.round(from[1] + ((to[1] - from[1]) * d) / length), 0, this.H - 1);
      const value = lum[y * this.W + x];
      if (previous !== null && Math.abs(value - previous) > 10 && d - last > quiet) {
        count++;
        last = d;
      }
      if (previous !== null && Math.abs(value - previous) > 10) last = d;
      previous = value;
    }
    return count;
  }

  pixels(box) {
    const region = this.clipped(box);
    return { ...region, data: this.base.getImageData(region.x, region.y, region.w, region.h).data };
  }

  /**
   * OCR boxes are loose and rarely centred on the glyphs. Pull one in (or let it
   * out a little) to the ink itself, so padding added around it is even on all sides.
   */
  inkBox(box) {
    const region = this.pixels(expandBox(box, Math.ceil(box.h * 0.25)));
    const { data, w, h } = region;

    // The background is whatever colour covers most of the region.
    const counts = new Map();
    for (let i = 0; i < w * h; i++) {
      const key = ((data[i * 4] >> 3) << 10) | ((data[i * 4 + 1] >> 3) << 5) | (data[i * 4 + 2] >> 3);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const [key] = [...counts].reduce((best, entry) => (entry[1] > best[1] ? entry : best));
    const bg = [(((key >> 10) & 31) << 3) | 4, (((key >> 5) & 31) << 3) | 4, ((key & 31) << 3) | 4];
    const ink = (x, y) => {
      const i = (y * w + x) * 4;
      return Math.max(Math.abs(data[i] - bg[0]), Math.abs(data[i + 1] - bg[1]), Math.abs(data[i + 2] - bg[2])) > 48;
    };

    const x0 = clamp(Math.round(box.x - region.x), 0, w - 1);
    const y0 = clamp(Math.round(box.y - region.y), 0, h - 1);
    const x1 = clamp(Math.round(box.x + box.w - region.x), x0 + 1, w);
    const y1 = clamp(Math.round(box.y + box.h - region.y), y0 + 1, h);
    const rowInk = (y, from, to) => {
      for (let x = from; x < to; x++) if (ink(x, y)) return true;
      return false;
    };
    const colInk = (x, from, to) => {
      for (let y = from; y < to; y++) if (ink(x, y)) return true;
      return false;
    };

    let top = y0;
    let bottom = y1 - 1;
    while (top <= bottom && !rowInk(top, x0, x1)) top++;
    if (top > bottom) return box;
    while (bottom > top && !rowInk(bottom, x0, x1)) bottom--;
    while (top > 0 && rowInk(top - 1, x0, x1)) top--;
    while (bottom < h - 1 && rowInk(bottom + 1, x0, x1)) bottom++;

    let left = x0;
    let right = x1 - 1;
    while (left < right && !colInk(left, top, bottom + 1)) left++;
    while (right > left && !colInk(right, top, bottom + 1)) right--;
    while (left > 0 && colInk(left - 1, top, bottom + 1)) left--;
    while (right < w - 1 && colInk(right + 1, top, bottom + 1)) right++;

    // Ink that runs all the way to the edge of the search area is a rule or a neighbour, not a glyph.
    if (top === 0) top = y0;
    if (bottom === h - 1) bottom = y1 - 1;
    if (left === 0) left = x0;
    if (right === w - 1) right = x1 - 1;

    const tight = { x: region.x + left, y: region.y + top, w: right - left + 1, h: bottom - top + 1 };
    return tight.w < box.w * 0.4 || tight.h < box.h * 0.3 ? box : tight;
  }

  /**
   * Grow a box to the thing it sits in. The colour that surrounds it (a button face,
   * a pill, the inside of a field, a card) is flooded outward and the bounds of that
   * area are the answer. "control" looks only in a band around the target, so a page
   * background is told apart from a button; "container" looks at the whole picture
   * and finds the card, panel or dialog. Returns null when nothing encloses the target.
   */
  fitControl(box, where, mode = 'control') {
    const container = mode === 'container';
    const reach = container ? Math.max(this.W, this.H) : Math.max(box.h * 5, 60 * this.k);
    const region = this.pixels({ x: 0, y: box.y - reach, w: this.W, h: box.h + reach * 2 });
    const { data, w, h } = region;
    const gap = Math.max(2, Math.round(box.h * 0.2));
    const rx0 = clamp(Math.round(box.x - gap), 0, w - 1);
    const rx1 = clamp(Math.round(box.x + box.w + gap), rx0, w - 1);
    const ry0 = clamp(Math.round(box.y - gap - region.y), 0, h - 1);
    const ry1 = clamp(Math.round(box.y + box.h + gap - region.y), ry0, h - 1);

    const ring = [];
    for (let x = rx0; x <= rx1; x++) ring.push(ry0 * w + x, ry1 * w + x);
    for (let y = ry0; y <= ry1; y++) ring.push(y * w + rx0, y * w + rx1);

    // The face is the commonest colour on a ring just outside the target.
    const buckets = new Map();
    for (const i of ring) {
      const key = ((data[i * 4] >> 3) << 10) | ((data[i * 4 + 1] >> 3) << 5) | (data[i * 4 + 2] >> 3);
      const bucket = buckets.get(key) ?? buckets.set(key, { n: 0, r: 0, g: 0, b: 0, exact: new Map() }).get(key);
      bucket.n++;
      bucket.r += data[i * 4];
      bucket.g += data[i * 4 + 1];
      bucket.b += data[i * 4 + 2];
      const rgb = (data[i * 4] << 16) | (data[i * 4 + 1] << 8) | data[i * 4 + 2];
      bucket.exact.set(rgb, (bucket.exact.get(rgb) ?? 0) + 1);
    }
    const top = [...buckets.values()].reduce((best, bucket) => (bucket.n > best.n ? bucket : best));
    const face = [top.r / top.n, top.g / top.n, top.b / top.n];
    // A lossless screenshot paints a flat face in exactly one colour, so a tight tolerance can
    // tell a white card from an off-white page; a JPEG needs room for its noise.
    const clean = Math.max(...top.exact.values()) / top.n > 0.9;
    const tolerance = clean ? 4 : 10;
    const step = (i, j) =>
      Math.max(Math.abs(data[i * 4] - data[j * 4]), Math.abs(data[i * 4 + 1] - data[j * 4 + 1]), Math.abs(data[i * 4 + 2] - data[j * 4 + 2]));
    const onFace = (i) =>
      Math.max(Math.abs(data[i * 4] - face[0]), Math.abs(data[i * 4 + 1] - face[1]), Math.abs(data[i * 4 + 2] - face[2])) <= tolerance;

    /** Flood from the ring. `joins(next, from)` decides whether a neighbouring pixel belongs. */
    const flood = (seeds, joins) => {
      const seen = new Uint8Array(w * h);
      const stack = [];
      for (const i of seeds) {
        if (!seen[i]) {
          seen[i] = 1;
          stack.push(i);
        }
      }
      let minX = w;
      let maxX = -1;
      let minY = h;
      let maxY = -1;
      while (stack.length) {
        const i = stack.pop();
        const x = i % w;
        const y = (i - x) / w;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        for (const next of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]) {
          if (next >= 0 && !seen[next] && joins(next, i)) {
            seen[next] = 1;
            stack.push(next);
          }
        }
      }
      if (maxX < 0) return null;

      const area = (maxX - minX + 1) * (maxY - minY + 1);
      const escaped = container
        ? area > this.W * this.H * 0.6
        : (minY === 0 && region.y > 0) || (maxY === h - 1 && region.y + h < this.H) || area > this.W * this.H * 0.3;

      // A real control ends at an edge. Where the flood merely ran out of tolerance (a
      // gradient drifting away from the colour it started with) the pixels just past the
      // boundary look the same as the ones on it.
      const sharp = (pixels, outward) => {
        let total = 0;
        let hard = 0;
        for (const i of pixels) {
          total++;
          const beyond = outward(i);
          if (beyond.some((j) => j < 0 || step(i, j) > tolerance + 1)) hard++;
        }
        return total === 0 || hard / total >= 0.5;
      };
      const column = (x0) => {
        const found = [];
        for (let y = minY; y <= maxY; y++) for (const x of x0) if (x >= 0 && x < w && seen[y * w + x]) found.push(y * w + x);
        return found;
      };
      const row = (y0) => {
        const found = [];
        for (const y of y0) if (y >= 0 && y < h) for (let x = minX; x <= maxX; x++) if (seen[y * w + x]) found.push(y * w + x);
        return found;
      };
      const out = (dx, dy) => (i) => {
        const x = i % w;
        const y = (i - x) / w;
        return [2, 3].map((n) => {
          const nx = x + dx * n;
          const ny = y + dy * n;
          // Past the edge of the picture is as hard an edge as there is.
          return nx < 0 || nx >= w || ny < 0 || ny >= h ? -1 : ny * w + nx;
        });
      };
      const soft = [
        sharp(column([minX, minX + 1]), out(-1, 0)),
        sharp(column([maxX, maxX - 1]), out(1, 0)),
        sharp(row([minY, minY + 1]), out(0, -1)),
        sharp(row([maxY, maxY - 1]), out(0, 1)),
      ].filter((ok) => !ok).length;
      // One pixel out, to take in the anti-aliased rim the flood stops short of.
      const bounds = this.clipped(expandBox({ x: minX, y: region.y + minY, w: maxX - minX + 1, h: maxY - minY + 1 }, 1));
      return { bounds, escaped, soft };
    };

    const flat = flood(
      ring.filter((i) => onFace(i)),
      (next) => onFace(next),
    );
    if (flat && !flat.escaped && flat.soft === 0) return flat.bounds;

    // A gradient face: follow the colour as it drifts, stopping only at real edges.
    const smooth = (i) => {
      const x = i % w;
      const y = (i - x) / w;
      return x > 0 && x < w - 1 && y > 0 && y < h - 1 && step(i, i - 1) <= 3 && step(i, i + 1) <= 3 && step(i, i - w) <= 3 && step(i, i + w) <= 3;
    };
    const graded = flood(ring.filter(smooth), (next, from) => step(next, from) <= 3);
    if (graded && !graded.escaped && graded.soft === 0) return graded.bounds;
    if (flat && !flat.escaped && flat.soft === 1) return flat.bounds;

    const what = container ? 'card, panel or dialog' : 'button, field or pill';
    const why =
      flat && !flat.escaped
        ? 'its edges are not clear enough to trace'
        : container
          ? 'the colour around it runs across most of the picture'
          : 'it sits on the page background';
    this.warn(`${where}: "fit": "${mode}" found no ${what} around this target (${why}); the target is used as given`);
    return null;
  }

  /** The box an annotation is about: `target`, `box`, or loose x/y/w/h. */
  ownTarget(annotation, where) {
    const loose = ['x', 'y', 'w', 'h', 'width', 'height'].some((key) => annotation[key] !== undefined);
    const given = [annotation.target !== undefined, annotation.box !== undefined, loose].filter(Boolean).length;
    if (given === 0) {
      throw usageError(
        `${where}: needs a "target"`,
        '"target" is [x, y, w, h], a text to find such as "Save", or {"text": ...} / {"ref": "<id>"}',
      );
    }
    if (given > 1) throw usageError(`${where}: give only one of "target", "box", or x/y/w/h`);
    if (annotation.target !== undefined) return this.resolveTarget(annotation.target, `${where}.target`);
    if (annotation.box !== undefined) {
      return { box: this.boxFromArray(annotation.box, `${where}.box`), kind: 'box', outset: 0 };
    }
    const w = annotation.w ?? annotation.width;
    const h = annotation.h ?? annotation.height;
    if ([annotation.x, annotation.y, w, h].some((v) => v === undefined)) {
      throw usageError(`${where}: x, y, w and h are all required when a box is given that way`);
    }
    return { box: this.boxFromArray([annotation.x, annotation.y, w, h], where), kind: 'box', outset: 0 };
  }

  /** Breathing room around a target. Literal boxes are taken as given; found text gets room by default. */
  paddedBox(annotation, target, where, factor) {
    let px = 0;
    let py = 0;
    if (annotation.padding !== undefined) {
      const padding = annotation.padding;
      if (Array.isArray(padding) && padding.length === 2) {
        px = this.size(padding[0], `${where}.padding[0]`, {});
        py = this.size(padding[1], `${where}.padding[1]`, {});
      } else {
        px = py = this.size(padding, `${where}.padding`, {});
      }
    } else if (target.kind === 'text' || (target.kind === 'union' && target.textHeight)) {
      // Text boxes are tight on the ink, so the same room on every side looks even.
      px = py = Math.max(3, Math.round(target.textHeight * factor * 1.1));
    } else if (target.kind === 'control' && factor >= 0.4) {
      // A thin, even gap between a control and the frame drawn around it.
      px = py = Math.round(3 * this.k);
    }
    const grown = expandBox(target.box, px + target.outset, py + target.outset);
    if (annotation.padding === undefined && target.kind === 'text' && target.room) {
      // Stop about halfway to the next word, so the frame does not lean on it.
      const left = Math.min(px, Math.max(2, target.room.left * 0.5));
      const right = Math.min(px, Math.max(2, target.room.right * 0.5));
      const above = Math.min(py, Math.max(2, target.room.above * 0.5));
      const below = Math.min(py, Math.max(2, target.room.below * 0.5));
      grown.x = target.box.x - left;
      grown.w = target.box.w + left + right;
      grown.y = target.box.y - above;
      grown.h = target.box.h + above + below;
    }
    return grown;
  }

  /**
   * An arrow end or a text position: a literal [x, y], or a target.
   * A target with an "anchor" is that point of its box; without one the caller
   * gets the box and decides (arrows stop at its edge).
   */
  resolvePoint(value, where) {
    if (Array.isArray(value) && value.length === 2) return { point: this.point(value, where) };
    const target = this.resolveTarget(value, where, POINT_KEYS);
    const box = expandBox(target.box, target.outset);
    const spec = isObject(value) ? value : {};
    const offset = spec.offset === undefined ? [0, 0] : this.point(spec.offset, `${where}.offset`);
    if (spec.anchor === undefined && spec.offset === undefined) return { box, shape: target.shape };
    const anchor = oneOf(spec.anchor ?? 'center', Object.keys(ANCHORS), `${where}.anchor`);
    const [x, y] = anchorPoint(box, anchor);
    return { point: [x + offset[0], y + offset[1]] };
  }

  // ---- shared style ----------------------------------------------------

  strokeWidth(annotation, where) {
    return annotation.strokeWidth === undefined
      ? this.style.strokeWidth
      : this.size(annotation.strokeWidth, `${where}.strokeWidth`, { min: 0.5 });
  }

  dash(annotation, strokeWidth, where) {
    const dash = annotation.dash;
    if (dash === undefined || dash === false) return [];
    if (dash === true) return [strokeWidth * 3, strokeWidth * 2.2];
    if (Array.isArray(dash) && dash.length >= 2) return dash.map((v, i) => this.size(v, `${where}.dash[${i}]`));
    throw usageError(`${where}.dash: expected true or [dash, gap]`);
  }

  fill(annotation, color, where) {
    if (annotation.fill === undefined || annotation.fill === false) return null;
    if (annotation.fill === true) return withAlpha(color, 0.15);
    return parseColor(annotation.fill, `${where}.fill`).css;
  }

  labelStyle(annotation, accent, where) {
    const fontSize =
      annotation.fontSize === undefined ? this.style.fontSize : this.size(annotation.fontSize, `${where}.fontSize`, { min: 4 });
    let background = null;
    if (annotation.background === true) background = accent;
    else if (typeof annotation.background === 'string') background = parseColor(annotation.background, `${where}.background`).css;
    else if (annotation.background !== undefined && annotation.background !== false) {
      throw usageError(`${where}.background: expected true or a colour`);
    }

    const same = (a, b) => parseColor(a).rgba.join() === parseColor(b).rgba.join();
    let textColor;
    if (annotation.textColor !== undefined) textColor = parseColor(annotation.textColor, `${where}.textColor`).css;
    else if (background && same(background, accent)) textColor = contrastOn(background);
    else textColor = accent;

    const haloSetting = annotation.halo ?? this.style.halo;
    let halo = null;
    if (!background && haloSetting) {
      halo =
        typeof haloSetting === 'string'
          ? parseColor(haloSetting, `${where}.halo`).css
          : luminance(textColor) > 0.7
            ? 'rgba(0, 0, 0, 0.75)'
            : '#ffffff';
    }

    return {
      fontSize,
      bold: annotation.bold ?? true,
      italic: annotation.italic ?? false,
      font: annotation.font ?? this.style.font,
      maxWidth: annotation.maxWidth === undefined ? undefined : this.size(annotation.maxWidth, `${where}.maxWidth`, { min: 1 }),
      align: oneOf(annotation.align ?? 'left', ['left', 'center', 'right'], `${where}.align`),
      background,
      textColor,
      halo,
      haloWidth: Math.max(1.5, fontSize * 0.075),
      padX: background ? Math.round(fontSize * 0.5) : 0,
      padY: background ? Math.round(fontSize * 0.2) : 0,
      radius: annotation.radius === undefined ? Math.round(fontSize * 0.35) : this.size(annotation.radius, `${where}.radius`),
    };
  }

  labelText(annotation, where) {
    if (typeof annotation.text !== 'string' || !annotation.text.trim()) {
      throw usageError(`${where}.text: expected the label text as a non-empty string`);
    }
    return annotation.text;
  }

  // ---- per-type resolution ---------------------------------------------

  resolveItem(index) {
    const item = this.items[index];
    if (item.resolved) return item.resolved;
    if (item.resolving) throw usageError(`${item.where}: "ref" loops back to itself`);
    item.resolving = true;
    const annotation = item.annotation;
    const base = {
      index,
      id: annotation.id,
      type: annotation.type,
      where: item.where,
      color: annotation.color === undefined ? this.style.color : parseColor(annotation.color, `${item.where}.color`).css,
      opacity: annotation.opacity === undefined ? 1 : number(annotation.opacity, `${item.where}.opacity`, { min: 0, max: 1 }),
    };
    try {
      item.resolved = { ...base, ...this[`resolve_${annotation.type}`](annotation, base, item.where) };
    } finally {
      item.resolving = false;
    }
    return item.resolved;
  }

  /**
   * A frame at the edge of the picture would lose a side (its stroke is drawn outside
   * the box). Pull it in just enough for the whole stroke to show.
   */
  onImage(box, sw) {
    const x0 = Math.max(box.x, sw + 1);
    const y0 = Math.max(box.y, sw + 1);
    const x1 = Math.min(box.x + box.w, this.W - sw - 1);
    const y1 = Math.min(box.y + box.h, this.H - sw - 1);
    // Only padding and stroke are trimmed. A box well off the picture is a mistake to report, not to hide.
    const trimmed = Math.max(x0 - box.x, y0 - box.y, box.x + box.w - x1, box.y + box.h - y1);
    if (trimmed > Math.max(12 * this.k, sw * 4) || x1 - x0 < 4 || y1 - y0 < 4) return box;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  resolve_rect(a, base, where) {
    const sw = this.strokeWidth(a, where);
    const box = this.onImage(this.paddedBox(a, this.ownTarget(a, where), where, 0.4), sw);
    return {
      box,
      sw,
      radius: a.radius === undefined ? Math.round(sw * 1.2) : this.size(a.radius, `${where}.radius`),
      fill: this.fill(a, base.color, where),
      dash: this.dash(a, sw, where),
      refBox: box,
      outset: sw,
      shape: 'rect',
    };
  }

  /** A literal box is the ellipse's bounding box; anything found or referenced is wrapped, not clipped. */
  ellipseBox(a, where) {
    const target = this.ownTarget(a, where);
    if (target.kind === 'box') return this.paddedBox(a, target, where, 0);
    const outer = expandBox(target.box, target.outset);
    const grown = expandBox(outer, (outer.w * (Math.SQRT2 - 1)) / 2, (outer.h * (Math.SQRT2 - 1)) / 2);
    return this.paddedBox(a, { ...target, box: grown, outset: 0 }, where, 0.1);
  }

  resolve_ellipse(a, base, where) {
    const sw = this.strokeWidth(a, where);
    const box = this.onImage(this.ellipseBox(a, where), sw);
    return { box, sw, fill: this.fill(a, base.color, where), dash: this.dash(a, sw, where), refBox: box, outset: sw, shape: 'ellipse' };
  }

  resolve_line(a, base, where) {
    return this.resolveSegment(a, where, false);
  }

  resolve_arrow(a, base, where) {
    return this.resolveSegment(a, where, true);
  }

  resolveSegment(a, where, isArrow) {
    if (a.from === undefined || a.to === undefined) throw usageError(`${where}: needs both "from" and "to"`);
    const sw = this.strokeWidth(a, where);
    const start = this.resolvePoint(a.from, `${where}.from`);
    const end = this.resolvePoint(a.to, `${where}.to`);
    const gap = a.gap === undefined ? sw + 3 : this.size(a.gap, `${where}.gap`);
    const startCentre = start.point ?? boxCenter(start.box);
    const endCentre = end.point ?? boxCenter(end.box);
    const from = start.point ?? edgePoint(expandBox(start.box, gap), endCentre, start.shape);
    const to = end.point ?? edgePoint(expandBox(end.box, gap), startCentre, end.shape);
    const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
    if (length < 2) {
      this.warn(`${where}: "from" and "to" resolve to the same place, nothing to draw`);
    } else if (isArrow && length < sw * 7) {
      this.warn(`${where}: "from" and "to" are only ${Math.round(length)} px apart, too close for a readable arrow - start it further away, or bend it around with "anchor" and "curve"`);
    }
    const bounds = normalizeBox({ x: from[0], y: from[1], w: to[0] - from[0], h: to[1] - from[1] });
    return {
      from,
      to,
      sw,
      head: isArrow ? oneOf(a.head ?? 'end', HEADS, `${where}.head`) : 'none',
      curve: !isArrow ? 0 : a.curve !== undefined ? number(a.curve, `${where}.curve`, { min: -1, max: 1 }) : this.clearCurve(from, to, sw, [start.box, end.box]),
      dash: this.dash(a, sw, where),
      refBox: bounds,
      outset: sw,
      shape: 'rect',
    };
  }

  /**
   * The bend for an arrow that was not given one: straight unless that strikes through
   * words, in which case the gentlest curve that misses the most of them.
   */
  clearCurve(from, to, sw, ends) {
    const own = ends.filter(Boolean).map((box) => expandBox(box, sw));
    const words = this.wordBoxes.filter((word) => !own.some((box) => intersectionArea(word, box) > 0));
    if (!words.length) return 0;
    const dx = to[0] - from[0];
    const dy = to[1] - from[1];
    const hits = (curve) => {
      const control = [(from[0] + to[0]) / 2 - dy * curve, (from[1] + to[1]) / 2 + dx * curve];
      const struck = new Set();
      const steps = Math.max(12, Math.round(Math.hypot(dx, dy) / 6));
      const stride = Math.ceil(steps / 10);
      let borders = 0;
      let previous = from;
      for (let n = 1; n <= steps; n++) {
        const t = n / steps;
        const x = (1 - t) * (1 - t) * from[0] + 2 * (1 - t) * t * control[0] + t * t * to[0];
        const y = (1 - t) * (1 - t) * from[1] + 2 * (1 - t) * t * control[1] + t * t * to[1];
        if (x < 0 || y < 0 || x > this.W || y > this.H) return Infinity;
        words.forEach((word, index) => {
          if (x >= word.x - sw && x <= word.x + word.w + sw && y >= word.y - sw && y <= word.y + word.h + sw) struck.add(index);
        });
        if (n % stride === 0 || n === steps) {
          borders += this.crossings(previous, [x, y]);
          previous = [x, y];
        }
      }
      return { words: struck.size, cost: struck.size + Math.min(borders, 12) * 0.2 };
    };
    const straight = hits(0);
    if (straight.words === 0) return 0;
    // Only a gentle bend: a wide swoop draws more attention than the words it avoids.
    let best = { curve: 0, cost: straight.cost };
    for (const curve of [0.12, -0.12, 0.22, -0.22]) {
      const found = hits(curve);
      const cost = found === Infinity ? Infinity : found.cost + Math.abs(curve) * 3;
      if (cost < best.cost) best = { curve, cost };
    }
    return best.curve;
  }

  resolve_text(a, base, where) {
    const style = this.labelStyle(a, base.color, where);
    const layout = layoutText(this.measure, this.labelText(a, where), style);
    if (a.at === undefined) throw usageError(`${where}: needs "at": [x, y] (top-left of the text unless "anchor" says otherwise)`);
    const at = this.resolvePoint(a.at, `${where}.at`);
    if (!at.point) {
      throw usageError(
        `${where}.at: a target needs an "anchor" to become a point`,
        'e.g. {"text": "Save", "anchor": "bottom", "offset": [0, 12]} - or use a "callout", which places its own label',
      );
    }
    const anchor = oneOf(a.anchor ?? 'top-left', Object.keys(ANCHORS), `${where}.anchor`);
    const box = boxFromAnchor(at.point, anchor, layout.width + style.padX * 2, layout.height + style.padY * 2);
    return { box, layout, style, refBox: box, outset: 0, shape: 'rect' };
  }

  resolve_callout(a, base, where) {
    const shape = oneOf(a.shape ?? 'rect', ['rect', 'ellipse', 'none'], `${where}.shape`);
    const sw = this.strokeWidth(a, where);
    const raw = shape === 'ellipse' ? this.ellipseBox(a, where) : this.paddedBox(a, this.ownTarget(a, where), where, shape === 'none' ? 0.1 : 0.4);
    const box = shape === 'none' ? raw : this.onImage(raw, sw);
    const style = this.labelStyle(a, base.color, where);
    // A label wider than most of the picture (a long sentence on a phone screenshot) is wrapped.
    if (style.maxWidth === undefined) {
      const limit = this.W * 0.62;
      if (layoutText(this.measure, this.labelText(a, where), style).width > limit) style.maxWidth = limit;
    }
    const layout = layoutText(this.measure, this.labelText(a, where), style);
    return {
      box,
      sw,
      shapeKind: shape,
      radius: a.radius === undefined ? Math.round(sw * 1.2) : this.size(a.radius, `${where}.radius`),
      fill: this.fill(a, base.color, where),
      dash: this.dash(a, sw, where),
      head: oneOf(a.head ?? 'end', HEADS, `${where}.head`),
      curve: a.curve === undefined ? 0 : number(a.curve, `${where}.curve`, { min: -1, max: 1 }),
      side: oneOf(a.side ?? 'auto', ['auto', ...SIDES], `${where}.side`),
      distance: a.distance === undefined ? null : this.size(a.distance, `${where}.distance`),
      labelAt: a.labelAt === undefined ? null : this.point(a.labelAt, `${where}.labelAt`),
      style,
      layout,
      labelW: layout.width + style.padX * 2,
      labelH: layout.height + style.padY * 2,
      label: null,
      refBox: box,
      outset: shape === 'none' ? 0 : sw,
      shape: shape === 'ellipse' ? 'ellipse' : 'rect',
    };
  }

  resolve_step(a, base, where) {
    if (typeof a.n !== 'number' && typeof a.n !== 'string') throw usageError(`${where}.n: expected the step number, e.g. 1`);
    let diameter = a.size === undefined ? Math.round(this.style.fontSize * 1.5) : this.size(a.size, `${where}.size`, { min: 6 });
    let centre;
    let auto = null;
    if (a.at !== undefined) {
      if (BOX_KEYS.some((key) => key !== 'padding' && a[key] !== undefined)) throw usageError(`${where}: give "at" or "target", not both`);
      const at = this.resolvePoint(a.at, `${where}.at`);
      centre = at.point ?? boxCenter(at.box);
    } else {
      const target = this.ownTarget(a, where);
      const box = this.paddedBox(a, target, where, 0.4);
      const round = target.shape === 'ellipse';
      if (a.anchor !== undefined) {
        centre = anchorPoint(box, oneOf(a.anchor, Object.keys(ANCHORS), `${where}.anchor`));
      } else {
        let found = this.badgeSpot(box, diameter, base.index, round);
        if (found.covers && a.size === undefined) {
          // In a crowded corner a slightly smaller badge may fit where the full one would hide a letter.
          const smaller = Math.round(diameter * 0.75);
          const retry = this.badgeSpot(box, smaller, base.index, round);
          if (!retry.covers) {
            found = retry;
            diameter = smaller;
          }
        }
        if (found.covers) {
          this.warn(`${where}: every place around the target has something in it, so the step badge covers part of the picture - check the output; a smaller "size", an "anchor" or "at": [x, y] can move it`);
        }
        centre = found.spot;
        (this.badgeKinds ??= new Set()).add(found.kind);
        if (a.size === undefined) auto = { box, round };
      }
    }
    return {
      ...this.badgeAt(centre, diameter),
      label: String(a.n),
      textColor: a.textColor === undefined ? contrastOn(base.color) : parseColor(a.textColor, `${where}.textColor`).css,
      shape: 'ellipse',
      auto,
    };
  }

  badgeAt(centre, diameter) {
    // A badge on a corner at the image edge would be cut in half: keep it whole.
    const ring = Math.max(2, diameter * 0.07);
    const reach = diameter / 2 + ring;
    const cx = clamp(centre[0], Math.min(reach, this.W / 2), Math.max(this.W - reach, this.W / 2));
    const cy = clamp(centre[1], Math.min(reach, this.H / 2), Math.max(this.H - reach, this.H / 2));
    const box = { x: cx - diameter / 2, y: cy - diameter / 2, w: diameter, h: diameter };
    return { box, refBox: box, outset: ring };
  }

  /** One badge had to shrink to fit: the others that placed themselves follow, so the steps read as a set. */
  evenBadges() {
    const auto = this.resolved.filter((item) => item.type === 'step' && item.auto);
    if (auto.length < 2) return;
    const smallest = Math.min(...auto.map((item) => item.box.w));
    for (const item of auto) {
      if (item.box.w <= smallest) continue;
      const found = this.badgeSpot(item.auto.box, smallest, item.index, item.auto.round);
      Object.assign(item, this.badgeAt(found.spot, smallest));
    }
  }

  /**
   * How much of the picture's own detail (text, icons) lies under a disc: the share of
   * its pixels that sit on an edge. The outline of `around` itself is not counted - a
   * badge on the corner of a button is meant to straddle that button's border.
   */
  detailUnder(centre, diameter, around) {
    const radius = diameter / 2;
    const region = this.pixels({ x: centre[0] - radius, y: centre[1] - radius, w: diameter + 1, h: diameter + 1 });
    const { data, w, h } = region;
    // `around` is the outer edge of the frame; the control's own border lies a little way inside it.
    const inner = Math.round(8 * this.k);
    const onOutline = (x, y) => {
      const left = x - around.x;
      const right = around.x + around.w - x;
      const top = y - around.y;
      const bottom = around.y + around.h - y;
      const depth = Math.min(left, right, top, bottom); // > 0 inside the frame, < 0 outside it
      return depth >= -2 && depth <= inner;
    };
    let counted = 0;
    let edges = 0;
    // Ink: pixels that are not the background colour. Told apart from edges because a hairline
    // rule has two edges but almost no ink, while a small glyph (a tick, a cross) is mostly ink.
    // The target's face and the page around it are two backgrounds, so each side has its own.
    const sides = [new Map(), new Map()];
    const seen = [];
    for (let y = 0; y < h - 1; y++) {
      for (let x = 0; x < w - 1; x++) {
        const px = region.x + x;
        const py = region.y + y;
        if (Math.hypot(px - centre[0], py - centre[1]) > radius || onOutline(px, py)) continue;
        counted++;
        const i = (y * w + x) * 4;
        const side = px >= around.x && px <= around.x + around.w && py >= around.y && py <= around.y + around.h ? 0 : 1;
        const key = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
        const entry = sides[side].get(key);
        if (entry) entry.n++;
        else sides[side].set(key, { n: 1, i });
        seen.push(side, i);
        const right = i + 4;
        const down = i + w * 4;
        const step = Math.max(
          Math.abs(data[i] - data[right]), Math.abs(data[i + 1] - data[right + 1]), Math.abs(data[i + 2] - data[right + 2]),
          Math.abs(data[i] - data[down]), Math.abs(data[i + 1] - data[down + 1]), Math.abs(data[i + 2] - data[down + 2]),
        );
        if (step > 28) edges++;
      }
    }
    if (!counted) return { edges: 0, ink: 0 };
    // A badge may straddle two plain areas (a toolbar under a title bar): any colour that fills
    // a good part of its side is ground. Letters never do - they are thin.
    const ground = sides.map((colours) => {
      let total = 0;
      for (const entry of colours.values()) total += entry.n;
      const ranked = [...colours.values()].sort((a, b) => b.n - a.n);
      return ranked.filter((entry, n) => n === 0 || entry.n >= total * 0.25).map((entry) => entry.i);
    });
    let ink = 0;
    for (let k = 0; k < seen.length; k += 2) {
      const i = seen[k + 1];
      const plain = ground[seen[k]].some(
        (g) => Math.max(Math.abs(data[i] - data[g]), Math.abs(data[i + 1] - data[g + 1]), Math.abs(data[i + 2] - data[g + 2])) <= 40,
      );
      if (!plain) ink++;
    }
    return { edges: edges / counted, ink: ink / counted };
  }

  /**
   * Where a step badge goes when no "anchor" is given: the top-left corner if that
   * hides nothing, otherwise the nearest spot around the target that does not sit on
   * text, an icon or another mark.
   */
  badgeSpot(box, diameter, ownIndex, round = false) {
    const r = diameter / 2;
    const gap = Math.max(2, diameter * 0.12);
    const right = box.x + box.w;
    const bottom = box.y + box.h;
    const [cx, cy] = boxCenter(box);
    // On an ellipse the "corners" are the points of its outline on the diagonals.
    const ex = round ? (box.w / 2) * (1 - Math.SQRT1_2) : 0;
    const ey = round ? (box.h / 2) * (1 - Math.SQRT1_2) : 0;
    // A badge on a corner of the frame plainly belongs to it; one beside it can drift towards a neighbour.
    const spots = [
      { kind: 'top-left', corner: true, at: [box.x + ex, box.y + ey] },
      { kind: 'top-right', corner: true, at: [right - ex, box.y + ey] },
      { kind: 'left', at: [box.x - r - gap, cy] },
      { kind: 'bottom-left', corner: true, at: [box.x + ex, bottom - ey] },
      { kind: 'above', at: [box.x + r, box.y - r - gap] },
      { kind: 'right', at: [right + r + gap, cy] },
      { kind: 'bottom-right', corner: true, at: [right - ex, bottom - ey] },
      { kind: 'below', at: [box.x + r, bottom + r + gap] },
      { kind: 'above', at: [cx, box.y - r - gap] },
      { kind: 'below', at: [cx, bottom + r + gap] },
      // Last resorts: a little way off, past whatever sits right beside the target.
      { kind: 'left', at: [box.x - r - gap - diameter * 0.55, cy] },
      { kind: 'right', at: [right + r + gap + diameter * 0.55, cy] },
    ];
    const marks = this.items
      .filter((item, index) => item.resolved && index !== ownIndex && item.resolved.type !== 'spotlight')
      .map((item) => expandBox(item.resolved.refBox, item.resolved.outset ?? 0));
    const others = this.wordBoxes.filter((word) => intersectionArea(word, box) < word.w * word.h * 0.5);
    let best = null;
    spots.forEach(({ kind, corner, at: wanted }, rank) => {
      // A target at the edge of the picture: a badge on its corner slides along until all of it is
      // on the picture. A badge beside the target would slide onto the target, so that spot is out.
      const spot = [clamp(wanted[0], r + 2, this.W - r - 2), clamp(wanted[1], r + 2, this.H - r - 2)];
      const moved = Math.hypot(spot[0] - wanted[0], spot[1] - wanted[1]);
      if (moved > (corner ? r : 0)) return;
      const disc = { x: spot[0] - r, y: spot[1] - r, w: diameter, h: diameter };
      // Covering another badge or the inside of another frame is as bad as covering text.
      const clash = marks.reduce((sum, mark) => {
        const same = Math.abs(mark.x - box.x) < 1 && Math.abs(mark.y - box.y) < 1 && Math.abs(mark.w - box.w) < 1 && Math.abs(mark.h - box.h) < 1;
        return same ? sum : sum + intersectionArea(disc, mark) / (diameter * diameter);
      }, 0);
      // Words matter most; a rule or a border under the badge matters much less than a letter.
      const inset = diameter * 0.1;
      const text = this.textUnder(expandBox(disc, -inset));
      const detail = this.detailUnder(spot, diameter * 1.14, box);
      // Numbered steps read as a set when their badges sit the same way round their targets.
      const familiar = this.badgeKinds?.has(kind) ? -0.012 : 0;
      // A border between a badge and its target (the edge of a card, the next row of a table)
      // puts the badge in someone else's space, however empty that space is.
      const nearest = [clamp(spot[0], box.x, right), clamp(spot[1], box.y, bottom)];
      const apart = corner ? 0 : Math.min(this.crossings(spot, nearest), 2);
      // Close beside someone else's words, a number reads as theirs.
      const halo = expandBox(disc, diameter * 0.35);
      const beside = others.reduce((sum, word) => sum + intersectionArea(halo, word), 0) / (halo.w * halo.h);
      const score = text * 2 + beside * 2 + detail.ink * 1.5 + detail.edges * 0.2 + clash * 0.5 + apart * 0.1 + rank * 0.002 + familiar;
      if (!best || score < best.score) {
        best = { spot, kind, score, covers: text > 0.02 || detail.ink > 0.06 || detail.edges > 0.1 || clash > 0.05 };
      }
    });
    return best ?? { spot: [box.x, box.y], kind: 'top-left', covers: false };
  }

  resolve_highlight(a, base, where) {
    const box = this.paddedBox(a, this.ownTarget(a, where), where, 0.12);
    return {
      box,
      color: a.color === undefined ? PALETTE.yellow : base.color,
      opacity: a.opacity === undefined ? null : base.opacity,
      radius: a.radius === undefined ? Math.round(3 * this.k) : this.size(a.radius, `${where}.radius`),
      refBox: box,
      outset: 0,
      shape: 'rect',
    };
  }

  resolve_blur(a, base, where) {
    const box = this.paddedBox(a, this.ownTarget(a, where), where, 0.2);
    const strength =
      a.strength === undefined ? clamp(Math.min(box.w, box.h) * 0.3, 6 * this.k, 40 * this.k) : this.size(a.strength, `${where}.strength`, { min: 1 });
    return { box, strength, refBox: box, outset: 0, shape: 'rect' };
  }

  resolve_pixelate(a, base, where) {
    const box = this.paddedBox(a, this.ownTarget(a, where), where, 0.2);
    const block = a.size === undefined ? clamp(Math.min(box.w, box.h) / 3, 6 * this.k, 32 * this.k) : this.size(a.size, `${where}.size`, { min: 2 });
    return { box, block: Math.round(block), refBox: box, outset: 0, shape: 'rect' };
  }

  resolve_redact(a, base, where) {
    const box = this.paddedBox(a, this.ownTarget(a, where), where, 0.2);
    return {
      box,
      color: a.color === undefined ? '#000000' : base.color,
      radius: a.radius === undefined ? 0 : this.size(a.radius, `${where}.radius`),
      refBox: box,
      outset: 0,
      shape: 'rect',
    };
  }

  resolve_spotlight(a, base, where) {
    const box = this.paddedBox(a, this.ownTarget(a, where), where, 0.5);
    return {
      box,
      opacity: a.opacity === undefined ? 0.55 : base.opacity,
      radius: a.radius === undefined ? Math.round(6 * this.k) : this.size(a.radius, `${where}.radius`),
      refBox: box,
      outset: 0,
      shape: 'rect',
    };
  }

  resolveAll() {
    // Report every unresolved target in one go, so fixing them does not take a run each.
    const unresolved = [];
    this.resolved = [];
    // Step badges go last: one that places itself has to know where every other mark is.
    const order = this.items.map((_, index) => index);
    const late = (index) => (this.items[index].annotation.type === 'step' ? 1 : 0);
    order.sort((a, b) => late(a) - late(b) || a - b);
    for (const index of order) {
      try {
        this.resolved.push(this.resolveItem(index));
      } catch (error) {
        if (!(error instanceof ShotmarkError) || error.exit !== EXIT.TARGET) throw error;
        if (!unresolved.some((seen) => seen.message === error.message)) unresolved.push(error);
      }
    }
    this.resolved.sort((a, b) => a.index - b.index);
    if (unresolved.length === 1) throw unresolved[0];
    if (unresolved.length > 1) {
      throw targetError(
        `${unresolved.length} targets could not be resolved`,
        unresolved.map((error) => `${error.message}${error.hint ? `\n${error.hint.replace(/^/gm, '  ')}` : ''}`).join('\n'),
      );
    }
    this.evenBadges();
    this.placeCallouts();
    const frame = { x: 0, y: 0, w: this.W, h: this.H };
    for (const item of this.resolved) {
      if (!boxInside(item.refBox, expandBox(frame, 1))) {
        this.warn(`${item.where} (${item.type}) reaches outside the ${this.W}x${this.H} image: [${roundBox(item.refBox).join(', ')}]`);
      }
    }
  }

  // ---- callout layout --------------------------------------------------

  placeCallouts() {
    const avoid = [];
    for (const item of this.resolved) {
      if (item.type === 'line' || item.type === 'arrow') continue;
      avoid.push({ box: expandBox(item.refBox, item.outset), owner: item.index });
    }
    for (const callout of this.resolved.filter((item) => item.type === 'callout')) {
      this.placeLabel(callout, avoid);
      avoid.push({ box: callout.label.box, owner: callout.index });
    }
  }

  /**
   * Shapes the label may take to find clear space: as written, re-wrapped onto two or
   * three lines (a narrow gap may take a short block), and - at a price, so only when
   * the alternative is covering something - set a fifth smaller.
   */
  labelVariants(callout) {
    const annotation = this.items[callout.index].annotation;
    const size = (layout, style, penalty) => ({ layout, style, penalty, w: layout.width + style.padX * 2, h: layout.height + style.padY * 2 });
    const variants = [size(callout.layout, callout.style, 0)];
    const wrappable = annotation.maxWidth === undefined && callout.layout.lines.length === 1;
    const words = annotation.text.trim().split(/\s+/).length;
    const wraps = (style, penalty) => {
      const single = layoutText(this.measure, annotation.text, style);
      // Never narrower than the longest word: that would break it in the middle.
      const longest = Math.max(...annotation.text.trim().split(/\s+/).map((part) => layoutText(this.measure, part, style).width));
      let narrowest = single.width;
      for (const lines of [2, 3]) {
        if (!wrappable || words < lines + 1) break;
        const layout = layoutText(this.measure, annotation.text, { ...style, maxWidth: Math.ceil(Math.max((single.width / lines) * 1.18, longest + 1)) });
        if (layout.lines.length === lines && layout.width < narrowest * 0.9) {
          variants.push(size(layout, style, penalty + (lines - 1) * 0.1));
          narrowest = layout.width;
        }
      }
    };
    wraps(callout.style, 0);
    if (annotation.fontSize === undefined && this.style.fontSizeGiven !== true) {
      const smaller = { ...callout.style, fontSize: Math.round(callout.style.fontSize * 0.8), haloWidth: callout.style.haloWidth * 0.8 };
      if (callout.style.maxWidth === undefined) {
        variants.push(size(layoutText(this.measure, annotation.text, smaller), smaller, 0.2));
        wraps(smaller, 0.2);
      }
    }
    return variants;
  }

  placeLabel(callout, avoid) {
    const target = expandBox(callout.box, callout.outset);
    let w = callout.labelW;
    let h = callout.labelH;
    const margin = Math.round(6 * this.k);
    const frame = { x: margin, y: margin, w: this.W - margin * 2, h: this.H - margin * 2 };
    const base = callout.distance ?? Math.round(Math.max(callout.style.fontSize * 2.6, 44 * this.k));
    const [cx, cy] = boxCenter(target);

    // Beside a target much longer than the label, the label may also line up with either end of it.
    const ALIGNS = ['center', 'start', 'end'];
    // ...and beside any target it may sit off-centre, when the centred spot has something in it.
    const SHIFTS = ['center', 'after', 'before'];
    const boxAt = (side, distance, align = 'center') => {
      const diagonal = distance * 0.72;
      const right = target.x + target.w;
      const bottom = target.y + target.h;
      const along = (from, to, mid, size) =>
        align === 'start' ? from : align === 'end' ? to - size : align === 'after' ? mid - size * 0.12 : align === 'before' ? mid - size * 0.88 : mid - size / 2;
      const alongX = along(target.x, right, cx, w);
      const alongY = along(target.y, bottom, cy, h);
      const spots = {
        right: [right + distance, alongY],
        left: [target.x - distance - w, alongY],
        bottom: [alongX, bottom + distance],
        top: [alongX, target.y - distance - h],
        'bottom-right': [right + diagonal, bottom + diagonal],
        'top-right': [right + diagonal, target.y - diagonal - h],
        'bottom-left': [target.x - diagonal - w, bottom + diagonal],
        'top-left': [target.x - diagonal - w, target.y - diagonal - h],
      };
      return { x: spots[side][0], y: spots[side][1], w, h };
    };
    const clampInto = (box) => ({
      ...box,
      x: clamp(box.x, frame.x, Math.max(frame.x, frame.x + frame.w - box.w)),
      y: clamp(box.y, frame.y, Math.max(frame.y, frame.y + frame.h - box.h)),
    });
    // Score the busiest cell as well as the average: a label that clips one word
    // of existing text is a bad spot even if the rest of it sits on blank space.
    const clutter = (box) => {
      const edge = clamp(Math.min(box.w, box.h), 24 * this.k, 64 * this.k);
      const nx = Math.ceil(box.w / edge);
      const ny = Math.ceil(box.h / edge);
      let worst = 0;
      let sum = 0;
      for (let ix = 0; ix < nx; ix++) {
        for (let iy = 0; iy < ny; iy++) {
          const value = this.stats.busyness({ x: box.x + (box.w / nx) * ix, y: box.y + (box.h / ny) * iy, w: box.w / nx, h: box.h / ny });
          worst = Math.max(worst, value);
          sum += value;
        }
      }
      return 0.4 * (sum / (nx * ny)) + 0.6 * worst;
    };
    // Where a segment that starts inside a box leaves it.
    const exit = (rect, inside, outside) => {
      const dx = outside[0] - inside[0];
      const dy = outside[1] - inside[1];
      const tx = dx > 0 ? (rect.x + rect.w - inside[0]) / dx : dx < 0 ? (rect.x - inside[0]) / dx : Infinity;
      const ty = dy > 0 ? (rect.y + rect.h - inside[1]) / dy : dy < 0 ? (rect.y - inside[1]) / dy : Infinity;
      const t = Math.min(tx, ty, 1);
      return [inside[0] + dx * t, inside[1] + dy * t];
    };
    // The arrow runs from the label to the part of the target nearest to it (not to its
    // centre), so a label beside a wide button gets a short straight arrow.
    const leader = (box, labelPad, targetPad) => {
      const around = expandBox(target, targetPad);
      const centre = boxCenter(box);
      if (callout.shape === 'ellipse') {
        return { from: edgePoint(expandBox(box, labelPad), [cx, cy]), to: edgePoint(around, centre, 'ellipse') };
      }
      const insetX = Math.min(around.w / 2, 16 * this.k);
      const insetY = Math.min(around.h / 2, 16 * this.k);
      const aim = [
        clamp(centre[0], around.x + insetX, around.x + around.w - insetX),
        clamp(centre[1], around.y + insetY, around.y + around.h - insetY),
      ];
      const to = exit(around, aim, centre);
      return { from: exit(expandBox(box, labelPad), centre, to), to };
    };
    // The arrow matters too: a leader line drawn across text or controls reads as noise.
    const pathClutter = (box) => {
      const { from, to } = leader(box, margin, margin);
      const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
      const probe = Math.max(8, callout.style.fontSize * 0.5);
      const steps = Math.floor(length / probe);
      let worst = 0;
      for (let i = 1; i < steps; i++) {
        const x = from[0] + ((to[0] - from[0]) * i) / steps;
        const y = from[1] + ((to[1] - from[1]) * i) / steps;
        worst = Math.max(worst, this.stats.busyness({ x: x - probe / 2, y: y - probe / 2, w: probe, h: probe }));
      }
      return worst;
    };
    // Words under the label, and words the arrow would strike through, count on top of general clutter.
    const words = this.wordBoxes.filter((word) => intersectionArea(word, target) < word.w * word.h * 0.5);
    const struck = (box) => {
      const { from, to } = leader(box, 0, margin);
      let hits = 0;
      for (const word of words) if (segmentHitsBox(from, to, word)) hits++;
      return Math.min(hits, 4);
    };
    // A label dropped into the gap of a row - a name on its left, a value on its right - splits what belongs together.
    const wedged = (box) => {
      const reach = callout.style.fontSize * 7;
      let left = false;
      let right = false;
      for (const word of words) {
        if (Math.min(box.y + box.h, word.y + word.h) - Math.max(box.y, word.y) < word.h * 0.5) continue;
        if (word.x + word.w <= box.x && box.x - (word.x + word.w) < reach) left = true;
        if (word.x >= box.x + box.w && word.x - (box.x + box.w) < reach) right = true;
      }
      return left && right ? 1 : 0;
    };
    // Pale borders and rules do not register as clutter, but a label lying across one still sits on a control.
    const bordersUnder = (breathing) => {
      const right = breathing.x + breathing.w;
      const bottom = breathing.y + breathing.h;
      const middle = breathing.x + breathing.w / 2;
      return Math.min(
        this.crossings([breathing.x, breathing.y], [right, breathing.y]) +
          this.crossings([breathing.x, bottom], [right, bottom]) +
          this.crossings([middle, breathing.y], [middle, bottom]),
        4,
      );
    };
    // A caption has no arrow to say whose it is, so nothing may come between it and its frame:
    // not a border (it would be inside the neighbour), not a rule.
    const captionFits = (box) => {
      const line = leader(box, 0, 0);
      return this.crossings(line.from, line.to) === 0 && bordersUnder(expandBox(box, margin)) === 0;
    };
    const cost = (box) => {
      const breathing = expandBox(box, margin);
      const line = leader(box, margin, margin);
      const crossed = Math.min(this.crossings(line.from, line.to), 4);
      const under = bordersUnder(breathing);
      let total =
        clutter(breathing) + pathClutter(box) * 0.6 + this.textUnder(breathing) * 3 + struck(box) * 0.3 + crossed * 0.15 + under * 0.08 + wedged(box) * 0.3;
      for (const other of avoid) {
        total += (intersectionArea(breathing, other.box) / (box.w * box.h)) * 4;
        if (other.owner !== callout.index) {
          const { from, to } = leader(box, 0, 0);
          if (segmentHitsBox(from, to, other.box)) total += 0.5;
        }
      }
      return total;
    };

    let box;
    let side = callout.side;
    if (callout.labelAt) {
      box = { x: callout.labelAt[0], y: callout.labelAt[1], w, h };
      side = 'manual';
    } else if (side !== 'auto') {
      // The side is fixed; how far out (and where along a long target) is still chosen for clear space.
      let best = null;
      if (callout.distance === null) {
        const straight = !side.includes('-');
        const room = side === 'top' || side === 'bottom' ? target.w > w * 1.3 : target.h > h * 1.3;
        [1, 0.65, 1.5, 2.2, 3.2].forEach((reach, reachRank) => {
          (straight && room ? ALIGNS : ['center']).forEach((align, alignRank) => {
            const spot = boxAt(side, base * reach, align);
            if (!boxInside(spot, frame)) return;
            const score = cost(spot) + reachRank * 0.05 + alignRank * 0.02;
            if (!best || score < best.score) best = { box: spot, score };
          });
        });
      }
      if (best) box = best.box;
      else {
        const wanted = boxAt(side, base);
        box = clampInto(wanted);
        if (box.x !== wanted.x || box.y !== wanted.y) {
          this.warn(`${callout.where}: the label does not fit on side "${side}" at this distance; it was pushed back inside the image`);
        }
      }
    } else {
      let best = null;
      this.labelVariants(callout).forEach((variant) => {
        w = variant.w;
        h = variant.h;
        SIDES.forEach((candidate, sideRank) => {
          const straight = !candidate.includes('-');
          const room = candidate === 'top' || candidate === 'bottom' ? target.w > w * 1.3 : target.h > h * 1.3;
          const aligns = !straight ? ['center'] : room ? ALIGNS : SHIFTS;
          // The last reach is a caption: the label sits right against the frame, with no room (or need) for an arrow.
          const caption = callout.shape === 'none' ? [] : [(margin * 2.2) / base];
          [1, 0.65, 1.5, 2.2, 3.2, 0.4, ...caption].forEach((reach, reachRank) => {
            aligns.forEach((align, alignRank) => {
              if (reachRank === 6 && !straight) return;
              const spot = boxAt(candidate, base * reach, align);
              if (!boxInside(spot, frame)) return;
              if (reachRank === 6 && !captionFits(spot)) return;
              const score = cost(spot) + sideRank * 0.03 + (reachRank === 6 ? 0.15 : reachRank * 0.05) + variant.penalty + alignRank * 0.02;
              if (!best || score < best.score) best = { box: spot, side: candidate, score, variant };
            });
          });
        });
      });
      w = (best?.variant ?? callout).w ?? callout.labelW;
      h = (best?.variant ?? callout).h ?? callout.labelH;
      if (best?.variant) {
        callout.layout = best.variant.layout;
        callout.style = best.variant.style;
        callout.labelW = w;
        callout.labelH = h;
      }
      if (!best) {
        // Nothing fits cleanly (target fills the image): take the least bad clamped spot.
        for (const candidate of SIDES) {
          const spot = clampInto(boxAt(candidate, base));
          const score = cost(spot);
          if (!best || score < best.score) best = { box: spot, side: candidate, score };
        }
        this.warn(`${callout.where}: no free spot for the label; it may overlap its target - consider "labelAt" or a shorter text`);
      }
      box = best.box;
      side = best.side;
      if (!callout.style.background && (clutter(expandBox(box, margin)) > 0.45 || this.textUnder(box) > 0.03)) {
        const annotation = this.items[callout.index].annotation;
        if (annotation.background === undefined) {
          // Text straight on top of other text is unreadable; a solid label at least says what it says.
          const solid = { ...this.labelStyle({ ...annotation, background: true }, callout.color, callout.where), maxWidth: callout.style.maxWidth };
          solid.fontSize = callout.style.fontSize;
          solid.padX = Math.round(solid.fontSize * 0.5);
          solid.padY = Math.round(solid.fontSize * 0.2);
          box = clampInto({ x: box.x - solid.padX, y: box.y - solid.padY, w: w + solid.padX * 2, h: h + solid.padY * 2 });
          callout.style = solid;
          callout.labelW = box.w;
          callout.labelH = box.h;
          this.warn(
            `${callout.where}: no clear space for the label, so it covers existing content and was given a solid background - check the output; "side", "labelAt" or a smaller "fontSize" can move it`,
          );
        } else {
          this.warn(
            `${callout.where}: the label sits on top of existing content - check the output; "background": true, a smaller "fontSize", or "labelAt" can fix it`,
          );
        }
      }
    }

    const labelGap = callout.style.background ? callout.sw + 2 : Math.round(callout.style.fontSize * 0.18);
    const { from, to } = leader(box, labelGap, callout.sw * 0.5 + 3);
    const overlapsTarget = intersectionArea(expandBox(box, labelGap), target) > 0;
    // An arrow too short to have a shaft is only a blob; a label that close reads as a caption without one.
    callout.label = { box, side, from, to, arrow: !overlapsTarget && Math.hypot(to[0] - from[0], to[1] - from[1]) > callout.sw * 5 };
  }

  // ---- drawing ---------------------------------------------------------

  render() {
    const canvas = createCanvas(this.W, this.H);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(this.image, 0, 0);
    const layer = (n) => this.resolved.filter((item) => LAYER[item.type] === n);

    for (const item of layer(0)) this.drawPixelEdit(ctx, canvas, item);
    for (const item of layer(1)) this.drawHighlight(ctx, item);
    this.drawSpotlights(ctx, layer(2));
    for (const item of layer(3)) this.styled(ctx, item, () => this.drawShape(ctx, item));
    for (const item of this.resolved) {
      if (item.type === 'text') this.styled(ctx, item, () => this.drawLabel(ctx, item.box, item.layout, item.style));
      if (item.type === 'callout') this.styled(ctx, item, () => this.drawLabel(ctx, item.label.box, item.layout, item.style));
      if (item.type === 'step') this.styled(ctx, item, () => this.drawStep(ctx, item));
    }
    return canvas;
  }

  styled(ctx, item, draw) {
    ctx.save();
    ctx.globalAlpha = item.opacity ?? 1;
    if (this.style.shadow) {
      ctx.shadowColor = 'rgba(0, 0, 0, 0.4)';
      ctx.shadowBlur = 5 * this.k;
      ctx.shadowOffsetY = 1.5 * this.k;
    }
    draw();
    ctx.restore();
  }

  clipped(box) {
    const x = clamp(Math.floor(box.x), 0, this.W - 1);
    const y = clamp(Math.floor(box.y), 0, this.H - 1);
    return {
      x,
      y,
      w: clamp(Math.ceil(box.x + box.w), x + 1, this.W) - x,
      h: clamp(Math.ceil(box.y + box.h), y + 1, this.H) - y,
    };
  }

  drawPixelEdit(ctx, canvas, item) {
    const box = this.clipped(item.box);
    if (item.type === 'redact') {
      ctx.save();
      ctx.fillStyle = item.color;
      ctx.beginPath();
      ctx.roundRect(box.x, box.y, box.w, box.h, item.radius);
      ctx.fill();
      ctx.restore();
      return;
    }
    if (item.type === 'pixelate') {
      const cols = Math.max(1, Math.round(box.w / item.block));
      const rows = Math.max(1, Math.round(box.h / item.block));
      const small = createCanvas(cols, rows);
      const sctx = small.getContext('2d');
      sctx.imageSmoothingEnabled = true;
      sctx.drawImage(canvas, box.x, box.y, box.w, box.h, 0, 0, cols, rows);
      ctx.save();
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(small, 0, 0, cols, rows, box.x, box.y, box.w, box.h);
      ctx.restore();
      return;
    }
    // Blur a larger patch than we keep, so the kept part is not darkened by the patch edge.
    const source = this.clipped(expandBox(box, Math.ceil(item.strength * 3)));
    const patch = createCanvas(source.w, source.h);
    const pctx = patch.getContext('2d');
    pctx.filter = `blur(${item.strength}px)`;
    pctx.drawImage(canvas, source.x, source.y, source.w, source.h, 0, 0, source.w, source.h);
    ctx.save();
    ctx.beginPath();
    ctx.rect(box.x, box.y, box.w, box.h);
    ctx.clip();
    ctx.drawImage(patch, source.x, source.y);
    ctx.restore();
  }

  drawHighlight(ctx, item) {
    // Marker ink multiplies on a light page; on a dark UI that would vanish, so tint instead.
    const light = this.stats.luminance(item.box) > 0.5;
    ctx.save();
    ctx.globalCompositeOperation = light ? 'multiply' : 'source-over';
    ctx.globalAlpha = item.opacity ?? (light ? 0.6 : 0.32);
    ctx.fillStyle = item.color;
    ctx.beginPath();
    ctx.roundRect(item.box.x, item.box.y, item.box.w, item.box.h, item.radius);
    ctx.fill();
    ctx.restore();
  }

  drawSpotlights(ctx, items) {
    if (!items.length) return;
    ctx.save();
    ctx.fillStyle = `rgba(0, 0, 0, ${Math.max(...items.map((item) => item.opacity))})`;
    ctx.beginPath();
    ctx.rect(0, 0, this.W, this.H);
    for (const item of items) ctx.roundRect(item.box.x, item.box.y, item.box.w, item.box.h, item.radius);
    ctx.fill('evenodd');
    ctx.restore();
  }

  drawShape(ctx, item) {
    if (item.type === 'line' || item.type === 'arrow') {
      drawArrow(ctx, item.from, item.to, item);
      return;
    }
    const kind = item.type === 'callout' ? item.shapeKind : item.type;
    if (kind !== 'none') this.drawOutline(ctx, kind, item);
    if (item.type === 'callout' && item.label.arrow) drawArrow(ctx, item.label.from, item.label.to, item);
  }

  /** The stroke sits outside the box, so it frames the content instead of covering its edge. */
  drawOutline(ctx, kind, item) {
    const outer = expandBox(item.box, item.sw / 2);
    ctx.beginPath();
    if (kind === 'ellipse') {
      const [cx, cy] = boxCenter(outer);
      ctx.ellipse(cx, cy, outer.w / 2, outer.h / 2, 0, 0, Math.PI * 2);
    } else {
      ctx.roundRect(outer.x, outer.y, outer.w, outer.h, item.radius ? item.radius + item.sw / 2 : 0);
    }
    if (item.fill) {
      ctx.save();
      ctx.shadowColor = 'transparent';
      ctx.fillStyle = item.fill;
      ctx.fill();
      ctx.restore();
    }
    ctx.lineWidth = item.sw;
    ctx.strokeStyle = item.color;
    ctx.lineJoin = 'round';
    ctx.setLineDash(item.dash);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  drawLabel(ctx, box, layout, style) {
    if (style.background) {
      ctx.fillStyle = style.background;
      ctx.beginPath();
      ctx.roundRect(box.x, box.y, box.w, box.h, style.radius);
      ctx.fill();
      ctx.shadowColor = 'transparent';
    }
    drawTextBlock(ctx, layout, box.x + style.padX, box.y + style.padY, {
      color: style.textColor,
      align: style.align,
      halo: style.halo,
      haloWidth: style.haloWidth,
    });
  }

  drawStep(ctx, item) {
    const [cx, cy] = boxCenter(item.box);
    const radius = item.box.w / 2;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fillStyle = item.color;
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.lineWidth = item.outset;
    ctx.strokeStyle = item.textColor;
    ctx.stroke();

    const fontSize = item.box.w * (item.label.length <= 1 ? 0.62 : item.label.length === 2 ? 0.5 : 0.36);
    const layout = layoutText(this.measure, item.label, { fontSize, bold: true, font: this.style.font });
    ctx.font = layout.font;
    ctx.fillStyle = item.textColor;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    const metrics = ctx.measureText(item.label);
    ctx.fillText(item.label, cx, cy + (metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2);
  }

  // ---- crop and report -------------------------------------------------

  extents() {
    const boxes = [];
    for (const item of this.resolved) {
      const reach = (item.outset ?? 0) + (item.sw ?? 0) * 2 + 2;
      boxes.push(expandBox(item.refBox, reach));
      if (item.type === 'callout') {
        boxes.push(item.label.box);
        if (item.label.arrow) boxes.push(expandBox(normalizeBox({ x: item.label.from[0], y: item.label.from[1], w: item.label.to[0] - item.label.from[0], h: item.label.to[1] - item.label.from[1] }), reach));
      }
    }
    return boxes;
  }

  resolveCrop() {
    const crop = this.spec.crop;
    if (crop === undefined || crop === null) return null;
    let box;
    if (isObject(crop) && crop.around !== undefined) {
      checkKeys(crop, ['around', 'padding'], 'spec.crop');
      oneOf(crop.around, ['annotations'], 'spec.crop.around');
      const boxes = this.extents();
      if (!boxes.length) throw usageError('spec.crop: "around": "annotations" needs at least one annotation');
      const padding = crop.padding === undefined ? Math.round(48 * this.k) : this.size(crop.padding, 'spec.crop.padding');
      box = expandBox(unionBoxes(boxes), padding);
    } else if (isObject(crop) && (crop.target !== undefined || crop.padding !== undefined)) {
      checkKeys(crop, ['target', 'padding'], 'spec.crop');
      if (crop.target === undefined) throw usageError('spec.crop: needs "target" or "around"');
      const target = this.resolveTarget(crop.target, 'spec.crop.target');
      const padding = crop.padding === undefined ? (target.kind === 'box' ? 0 : Math.round(32 * this.k)) : this.size(crop.padding, 'spec.crop.padding');
      box = expandBox(target.box, padding + target.outset);
    } else {
      return this.clipped(this.resolveTarget(crop, 'spec.crop').box);
    }
    return this.quietCrop(this.clipped(box));
  }

  /**
   * A computed crop edge that runs through a line of text looks careless. Nudge each
   * edge outward (or, failing that, inward) to the nearest row or column that crosses
   * nothing. A crop given as explicit coordinates is left exactly as asked.
   */
  quietCrop(crop) {
    const reach = Math.round(40 * this.k);
    const keep = unionBoxes(this.extents());
    const busy = (x, y, w, h) => {
      const region = this.pixels({ x, y, w, h });
      const { data } = region;
      const n = region.w * region.h;
      let edges = 0;
      for (let i = 1; i < n; i++) {
        const a = i * 4;
        const b = a - 4;
        if (Math.max(Math.abs(data[a] - data[b]), Math.abs(data[a + 1] - data[b + 1]), Math.abs(data[a + 2] - data[b + 2])) > 40) edges++;
      }
      return edges > 3;
    };
    const settle = (at, outward, limit, isBusy, innerLimit) => {
      if (!isBusy(at)) return at;
      for (let d = 1; d <= reach; d++) {
        const out = at + outward * d;
        if (outward < 0 ? out < limit : out > limit) break;
        if (!isBusy(out)) return out;
      }
      for (let d = 1; d <= reach; d++) {
        const inn = at - outward * d;
        if (outward < 0 ? inn > innerLimit : inn < innerLimit) break;
        if (!isBusy(inn)) return inn;
      }
      return at;
    };
    const top = settle(crop.y, -1, 0, (y) => busy(crop.x, y, crop.w, 1), keep.y - 2);
    const bottom = settle(crop.y + crop.h - 1, 1, this.H - 1, (y) => busy(crop.x, y, crop.w, 1), keep.y + keep.h + 2);
    const column = (x) => {
      // A column of pixels, read top to bottom.
      const region = this.pixels({ x, y: top, w: 1, h: bottom - top + 1 });
      let edges = 0;
      for (let i = 1; i < region.h; i++) {
        const a = i * 4;
        const b = a - 4;
        if (Math.max(Math.abs(region.data[a] - region.data[b]), Math.abs(region.data[a + 1] - region.data[b + 1]), Math.abs(region.data[a + 2] - region.data[b + 2])) > 40) edges++;
      }
      return edges > 3;
    };
    const left = settle(crop.x, -1, 0, column, keep.x - 2);
    const right = settle(crop.x + crop.w - 1, 1, this.W - 1, column, keep.x + keep.w + 2);
    return this.clipped({ x: left, y: top, w: right - left + 1, h: bottom - top + 1 });
  }

  report() {
    return this.resolved.map((item) => {
      const entry = { index: item.index, type: item.type };
      if (item.id) entry.id = item.id;
      if (item.type === 'line' || item.type === 'arrow') {
        entry.from = roundPoint(item.from);
        entry.to = roundPoint(item.to);
      } else {
        entry.box = roundBox(item.refBox);
      }
      if (item.type === 'callout') {
        entry.label = roundBox(item.label.box);
        entry.side = item.label.side;
      }
      return entry;
    });
  }
}

function drawArrow(ctx, from, to, { color, sw, head = 'end', curve = 0, dash = [] }) {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const length = Math.hypot(dx, dy);
  if (length < 2) return;

  const control = curve ? [(from[0] + to[0]) / 2 - dy * curve, (from[1] + to[1]) / 2 + dx * curve] : null;
  const unit = ([x, y]) => {
    const n = Math.hypot(x, y) || 1;
    return [x / n, y / n];
  };
  const endDir = unit(control ? [to[0] - control[0], to[1] - control[1]] : [dx, dy]);
  const startDir = unit(control ? [from[0] - control[0], from[1] - control[1]] : [-dx, -dy]);

  const heads = (head === 'both' ? 2 : head === 'none' ? 0 : 1) || 1;
  const shrink = Math.min(1, (length * 0.5) / heads / Math.max(sw * 5, 12));
  const headLength = Math.max(sw * 5, 12) * shrink;
  const headWidth = Math.max(sw * 4.2, 10) * shrink;
  const atEnd = head === 'end' || head === 'both';
  const atStart = head === 'start' || head === 'both';
  // The shaft stops inside the head so its square end never pokes past the tip.
  const inset = headLength * 0.75;
  const shaftEnd = atEnd ? [to[0] - endDir[0] * inset, to[1] - endDir[1] * inset] : to;
  const shaftStart = atStart ? [from[0] - startDir[0] * inset, from[1] - startDir[1] * inset] : from;

  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = sw;
  ctx.lineCap = dash.length ? 'butt' : 'round';
  ctx.lineJoin = 'round';
  ctx.setLineDash(dash);
  ctx.beginPath();
  ctx.moveTo(...shaftStart);
  if (control) ctx.quadraticCurveTo(...control, ...shaftEnd);
  else ctx.lineTo(...shaftEnd);
  ctx.stroke();
  ctx.setLineDash([]);

  const drawHead = (tip, dir) => {
    const back = [tip[0] - dir[0] * headLength, tip[1] - dir[1] * headLength];
    const notch = [tip[0] - dir[0] * headLength * 0.78, tip[1] - dir[1] * headLength * 0.78];
    const normal = [-dir[1] * (headWidth / 2), dir[0] * (headWidth / 2)];
    ctx.beginPath();
    ctx.moveTo(...tip);
    ctx.lineTo(back[0] + normal[0], back[1] + normal[1]);
    ctx.lineTo(...notch);
    ctx.lineTo(back[0] - normal[0], back[1] - normal[1]);
    ctx.closePath();
    ctx.fill();
  };
  if (atEnd) drawHead(to, endDir);
  if (atStart) drawHead(from, startDir);
  ctx.restore();
}

/**
 * Draw `spec` over the image at `input`.
 * @returns {{ canvas: import('@napi-rs/canvas').Canvas, report: object }}
 */
export async function annotate({ input, spec, ocr }) {
  const normalized = normalizeSpec(spec);
  let image;
  try {
    image = await loadImage(fs.readFileSync(input));
  } catch (error) {
    throw ioError(`cannot read image ${input}: ${error.message}`);
  }
  const scene = new Scene(image, normalized, { imagePath: input, ocr });
  scene.resolveAll();
  const crop = scene.resolveCrop();
  let canvas = scene.render();
  if (crop) {
    const cropped = createCanvas(crop.w, crop.h);
    cropped.getContext('2d').drawImage(canvas, -crop.x, -crop.y);
    canvas = cropped;
  }
  return {
    canvas,
    report: {
      source: { width: scene.W, height: scene.H },
      width: canvas.width,
      height: canvas.height,
      ...(crop ? { crop: roundBox(crop) } : {}),
      annotations: scene.report(),
      warnings: scene.warnings,
    },
  };
}

export const ANNOTATION_TYPES = Object.keys(TYPE_KEYS);
