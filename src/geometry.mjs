/** Boxes are {x, y, w, h} in image pixels, origin top-left. Points are [x, y]. */

export const ANCHORS = {
  'top-left': [0, 0],
  top: [0.5, 0],
  'top-right': [1, 0],
  left: [0, 0.5],
  center: [0.5, 0.5],
  right: [1, 0.5],
  'bottom-left': [0, 1],
  bottom: [0.5, 1],
  'bottom-right': [1, 1],
};

export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function normalizeBox({ x, y, w, h }) {
  return { x: w < 0 ? x + w : x, y: h < 0 ? y + h : y, w: Math.abs(w), h: Math.abs(h) };
}

export function expandBox(box, px, py = px) {
  return { x: box.x - px, y: box.y - py, w: box.w + px * 2, h: box.h + py * 2 };
}

export function unionBoxes(boxes) {
  const x1 = Math.min(...boxes.map((b) => b.x));
  const y1 = Math.min(...boxes.map((b) => b.y));
  const x2 = Math.max(...boxes.map((b) => b.x + b.w));
  const y2 = Math.max(...boxes.map((b) => b.y + b.h));
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

export const boxCenter = (box) => [box.x + box.w / 2, box.y + box.h / 2];

export function anchorPoint(box, anchor) {
  const [fx, fy] = ANCHORS[anchor];
  return [box.x + box.w * fx, box.y + box.h * fy];
}

export function boxFromAnchor(point, anchor, w, h) {
  const [fx, fy] = ANCHORS[anchor];
  return { x: point[0] - w * fx, y: point[1] - h * fy, w, h };
}

export function intersectionArea(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

export const containsPoint = (box, [px, py]) =>
  px >= box.x && px <= box.x + box.w && py >= box.y && py <= box.y + box.h;

export const boxInside = (inner, outer) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.w <= outer.x + outer.w &&
  inner.y + inner.h <= outer.y + outer.h;

/**
 * Where the ray from the box centre toward `toward` leaves the box (or the
 * ellipse inscribed in it). Falls back to the centre when `toward` is inside.
 */
export function edgePoint(box, toward, shape = 'rect') {
  const [cx, cy] = boxCenter(box);
  const dx = toward[0] - cx;
  const dy = toward[1] - cy;
  if (dx === 0 && dy === 0) return [cx, cy];
  const rx = box.w / 2;
  const ry = box.h / 2;
  if (rx <= 0 || ry <= 0) return [cx, cy];
  const t =
    shape === 'ellipse'
      ? 1 / Math.hypot(dx / rx, dy / ry)
      : Math.min(dx === 0 ? Infinity : rx / Math.abs(dx), dy === 0 ? Infinity : ry / Math.abs(dy));
  if (t >= 1) return [cx, cy];
  return [cx + dx * t, cy + dy * t];
}

/** Liang-Barsky: does the segment p1-p2 pass through the box? */
export function segmentHitsBox(p1, p2, box) {
  let t0 = 0;
  let t1 = 1;
  const dx = p2[0] - p1[0];
  const dy = p2[1] - p1[1];
  const checks = [
    [-dx, p1[0] - box.x],
    [dx, box.x + box.w - p1[0]],
    [-dy, p1[1] - box.y],
    [dy, box.y + box.h - p1[1]],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return false;
      continue;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
  }
  return t0 < t1;
}

export const roundBox = (box) => [box.x, box.y, box.w, box.h].map((v) => Math.round(v));
export const roundPoint = (point) => point.map((v) => Math.round(v));
