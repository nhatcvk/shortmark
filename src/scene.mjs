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
import { findText, runOcr } from './ocr.mjs';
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
    // Stroke and type sizes follow the image so a retina capture is not annotated in hairlines.
    this.k = clamp(this.W / 1400, 1, 4);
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
          ? Math.round(24 * this.k)
          : number(style.fontSize, 'spec.style.fontSize', { min: 4 }) * this.scale,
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
    oneOf(target.fit, ['control'], `${where}.fit`);
    const fitted = this.fitControl(expandBox(found.box, found.outset), where);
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
    return {
      box: unionBoxes(boxes),
      kind: 'text',
      outset: 0,
      textHeight: Math.min(...boxes.map((box) => box.h)),
    };
  }

  // ---- reading the picture ---------------------------------------------

  /** Pixels of a region of the untouched image. */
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
   * Grow a box to the control it sits in: flood the flat colour that surrounds it
   * (a button face, a pill, the inside of a field) and take that area's bounds.
   * Returns null when the surrounding colour is just the page.
   */
  fitControl(box, where) {
    const reach = Math.max(box.h * 5, 60 * this.k);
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

    // The control's face is the commonest colour on a ring just outside the target.
    const buckets = new Map();
    for (const i of ring) {
      const key = ((data[i * 4] >> 3) << 10) | ((data[i * 4 + 1] >> 3) << 5) | (data[i * 4 + 2] >> 3);
      const bucket = buckets.get(key) ?? buckets.set(key, { n: 0, r: 0, g: 0, b: 0 }).get(key);
      bucket.n++;
      bucket.r += data[i * 4];
      bucket.g += data[i * 4 + 1];
      bucket.b += data[i * 4 + 2];
    }
    const top = [...buckets.values()].reduce((best, bucket) => (bucket.n > best.n ? bucket : best));
    const face = [top.r / top.n, top.g / top.n, top.b / top.n];
    const onFace = (i) =>
      Math.max(Math.abs(data[i * 4] - face[0]), Math.abs(data[i * 4 + 1] - face[1]), Math.abs(data[i * 4 + 2] - face[2])) <= 10;

    const seen = new Uint8Array(w * h);
    const stack = [];
    for (const i of ring) {
      if (!seen[i] && onFace(i)) {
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
        if (next >= 0 && !seen[next] && onFace(next)) {
          seen[next] = 1;
          stack.push(next);
        }
      }
    }

    // Reaching the limit of the search band means the colour is the page, not a control.
    const escaped =
      maxX < 0 ||
      (minY === 0 && region.y > 0) ||
      (maxY === h - 1 && region.y + h < this.H) ||
      (maxX - minX + 1) * (maxY - minY + 1) > this.W * this.H * 0.3;
    if (escaped) {
      this.warn(`${where}: "fit": "control" found no button, field or pill around this target (it sits on the page background); the target is used as given`);
      return null;
    }
    // One pixel out, to take in the anti-aliased rim the flood stops short of.
    return this.clipped(expandBox({ x: minX, y: region.y + minY, w: maxX - minX + 1, h: maxY - minY + 1 }, 1));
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
    return expandBox(target.box, px + target.outset, py + target.outset);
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

  resolve_rect(a, base, where) {
    const sw = this.strokeWidth(a, where);
    const box = this.paddedBox(a, this.ownTarget(a, where), where, 0.4);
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
    const box = this.ellipseBox(a, where);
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
    if (Math.hypot(to[0] - from[0], to[1] - from[1]) < 2) {
      this.warn(`${where}: "from" and "to" resolve to the same place, nothing to draw`);
    }
    const bounds = normalizeBox({ x: from[0], y: from[1], w: to[0] - from[0], h: to[1] - from[1] });
    return {
      from,
      to,
      sw,
      head: isArrow ? oneOf(a.head ?? 'end', HEADS, `${where}.head`) : 'none',
      curve: isArrow && a.curve !== undefined ? number(a.curve, `${where}.curve`, { min: -1, max: 1 }) : 0,
      dash: this.dash(a, sw, where),
      refBox: bounds,
      outset: sw,
      shape: 'rect',
    };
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
    const box = shape === 'ellipse' ? this.ellipseBox(a, where) : this.paddedBox(a, this.ownTarget(a, where), where, shape === 'none' ? 0.1 : 0.4);
    const style = this.labelStyle(a, base.color, where);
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
    const diameter = a.size === undefined ? Math.round(this.style.fontSize * 1.5) : this.size(a.size, `${where}.size`, { min: 6 });
    let centre;
    if (a.at !== undefined) {
      if (BOX_KEYS.some((key) => key !== 'padding' && a[key] !== undefined)) throw usageError(`${where}: give "at" or "target", not both`);
      const at = this.resolvePoint(a.at, `${where}.at`);
      centre = at.point ?? boxCenter(at.box);
    } else {
      const box = this.paddedBox(a, this.ownTarget(a, where), where, 0.4);
      centre = anchorPoint(box, oneOf(a.anchor ?? 'top-left', Object.keys(ANCHORS), `${where}.anchor`));
    }
    // A badge on a corner at the image edge would be cut in half: keep it whole.
    const ring = Math.max(2, diameter * 0.07);
    const reach = diameter / 2 + ring;
    const cx = clamp(centre[0], Math.min(reach, this.W / 2), Math.max(this.W - reach, this.W / 2));
    const cy = clamp(centre[1], Math.min(reach, this.H / 2), Math.max(this.H - reach, this.H / 2));
    const box = { x: cx - diameter / 2, y: cy - diameter / 2, w: diameter, h: diameter };
    return {
      box,
      label: String(a.n),
      textColor: a.textColor === undefined ? contrastOn(base.color) : parseColor(a.textColor, `${where}.textColor`).css,
      refBox: box,
      outset: ring,
      shape: 'ellipse',
    };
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
    this.items.forEach((_, index) => {
      try {
        this.resolved.push(this.resolveItem(index));
      } catch (error) {
        if (!(error instanceof ShotmarkError) || error.exit !== EXIT.TARGET) throw error;
        if (!unresolved.some((seen) => seen.message === error.message)) unresolved.push(error);
      }
    });
    if (unresolved.length === 1) throw unresolved[0];
    if (unresolved.length > 1) {
      throw targetError(
        `${unresolved.length} targets could not be resolved`,
        unresolved.map((error) => `${error.message}${error.hint ? `\n${error.hint.replace(/^/gm, '  ')}` : ''}`).join('\n'),
      );
    }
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

  placeLabel(callout, avoid) {
    const target = expandBox(callout.box, callout.outset);
    const w = callout.labelW;
    const h = callout.labelH;
    const margin = Math.round(6 * this.k);
    const frame = { x: margin, y: margin, w: this.W - margin * 2, h: this.H - margin * 2 };
    const base = callout.distance ?? Math.round(Math.max(callout.style.fontSize * 2.6, 44 * this.k));
    const [cx, cy] = boxCenter(target);

    const boxAt = (side, distance) => {
      const diagonal = distance * 0.72;
      const right = target.x + target.w;
      const bottom = target.y + target.h;
      const spots = {
        right: [right + distance, cy - h / 2],
        left: [target.x - distance - w, cy - h / 2],
        bottom: [cx - w / 2, bottom + distance],
        top: [cx - w / 2, target.y - distance - h],
        'bottom-right': [right + diagonal, bottom + diagonal],
        'top-right': [right + diagonal, target.y - diagonal - h],
        'bottom-left': [target.x - diagonal - w, bottom + diagonal],
        'top-left': [target.x - diagonal - w, target.y - diagonal - h],
      };
      return { x: spots[side][0], y: spots[side][1], w, h };
    };
    const clampInto = (box) => ({
      ...box,
      x: clamp(box.x, frame.x, Math.max(frame.x, frame.x + frame.w - w)),
      y: clamp(box.y, frame.y, Math.max(frame.y, frame.y + frame.h - h)),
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
    // The arrow matters too: a leader line drawn across text or controls reads as noise.
    const pathClutter = (box) => {
      const from = edgePoint(expandBox(box, margin), [cx, cy]);
      const to = edgePoint(expandBox(target, margin), boxCenter(box), callout.shape);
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
    const cost = (box) => {
      const breathing = expandBox(box, margin);
      let total = clutter(breathing) + pathClutter(box) * 0.6;
      for (const other of avoid) {
        total += (intersectionArea(breathing, other.box) / (w * h)) * 4;
        if (other.owner !== callout.index && segmentHitsBox(boxCenter(box), [cx, cy], other.box)) total += 0.5;
      }
      return total;
    };

    let box;
    let side = callout.side;
    if (callout.labelAt) {
      box = { x: callout.labelAt[0], y: callout.labelAt[1], w, h };
      side = 'manual';
    } else if (side !== 'auto') {
      const wanted = boxAt(side, base);
      box = clampInto(wanted);
      if (box.x !== wanted.x || box.y !== wanted.y) {
        this.warn(`${callout.where}: the label does not fit on side "${side}" at this distance; it was pushed back inside the image`);
      }
    } else {
      let best = null;
      SIDES.forEach((candidate, sideRank) => {
        [1, 0.65, 1.5, 2.2, 3.2].forEach((reach, reachRank) => {
          const spot = boxAt(candidate, base * reach);
          if (!boxInside(spot, frame)) return;
          const score = cost(spot) + sideRank * 0.03 + reachRank * 0.05;
          if (!best || score < best.score) best = { box: spot, side: candidate, score };
        });
      });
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
      if (!callout.style.background && clutter(expandBox(box, margin)) > 0.45) {
        this.warn(
          `${callout.where}: the label sits on top of existing content - check the output; "background": true, a smaller "fontSize", or "labelAt" can fix it`,
        );
      }
    }

    const labelGap = callout.style.background ? callout.sw + 2 : Math.round(callout.style.fontSize * 0.18);
    const from = edgePoint(expandBox(box, labelGap), [cx, cy]);
    const to = edgePoint(expandBox(target, callout.sw * 0.5 + 3), boxCenter(box), callout.shape);
    const overlapsTarget = intersectionArea(expandBox(box, labelGap), target) > 0;
    callout.label = { box, side, from, to, arrow: !overlapsTarget && Math.hypot(to[0] - from[0], to[1] - from[1]) > callout.sw * 4 };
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
      box = this.resolveTarget(crop, 'spec.crop').box;
    }
    return this.clipped(box);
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
