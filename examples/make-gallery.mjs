// Draws one small mock card per annotation type and marks each with shotmark,
// using literal coordinates only (so it runs on any platform).
//   node examples/make-gallery.mjs   ->  examples/gallery.png
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const COLUMNS = 4;
const TILE_W = 300;
const TILE_H = 196;
const MARGIN = 20;

// Each entry: the caption, and the marks for a card whose top-left corner is (x, y).
const TILES = [
  ['rect', (x, y) => [{ type: 'rect', target: [x + 156, y + 78, 90, 30], padding: 4 }]],
  ['ellipse', (x, y) => [{ type: 'ellipse', target: [x + 4, y + 38, 158, 28] }]],
  ['arrow', (x, y) => [{ type: 'arrow', from: [x + 40, y + 100], to: [x + 150, y + 93] }]],
  ['line', (x, y) => [{ type: 'line', from: [x + 14, y + 35], to: [x + 112, y + 35] }]],
  ['text', (x, y) => [{ type: 'text', text: 'Due Friday', at: [x + 150, y + 14] }]],
  ['callout', (x, y) => [{ type: 'callout', target: [x + 156, y + 78, 90, 30], padding: 4, text: 'Click here', side: 'left' }]],
  ['step', (x, y) => [
    { type: 'step', n: 1, at: [x + 150, y + 52] },
    { type: 'step', n: 2, at: [x + 144, y + 93] },
  ]],
  ['highlight', (x, y) => [{ type: 'highlight', target: [x + 10, y + 41, 142, 22] }]],
  ['spotlight', (x, y) => [{ type: 'spotlight', target: [x + 156, y + 78, 90, 30], padding: 6 }]],
  ['redact', (x, y) => [{ type: 'redact', target: [x + 12, y + 66, 122, 20] }]],
  ['blur', (x, y) => [{ type: 'blur', target: [x + 12, y + 66, 122, 20] }]],
  ['pixelate', (x, y) => [{ type: 'pixelate', target: [x + 12, y + 66, 122, 20], size: 6 }]],
];

const rows = Math.ceil(TILES.length / COLUMNS);
const canvas = createCanvas(COLUMNS * TILE_W + MARGIN * 2, rows * TILE_H + MARGIN * 2);
const ctx = canvas.getContext('2d');
const text = (value, x, y, { size = 13, weight = 'normal', color = '#1f2937', align = 'left', family = '"Helvetica Neue", Arial, sans-serif' } = {}) => {
  ctx.font = `${weight} ${size}px ${family}`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.fillText(value, x, y);
};

ctx.fillStyle = '#f3f4f6';
ctx.fillRect(0, 0, canvas.width, canvas.height);

const annotations = [];
// A spotlight dims the whole picture, so that card is rendered on its own and pasted back in.
let spotlight;
TILES.forEach(([name, marks], index) => {
  const x = MARGIN + (index % COLUMNS) * TILE_W + 20;
  const y = MARGIN + Math.floor(index / COLUMNS) * TILE_H + 14;

  ctx.beginPath();
  ctx.roundRect(x, y, 260, 120, 8);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.strokeStyle = '#e5e7eb';
  ctx.lineWidth = 1;
  ctx.stroke();
  text('Invoice #1042', x + 14, y + 24, { size: 14, weight: 'bold' });
  text('Total due   $240.00', x + 14, y + 52);
  text('jane@example.com', x + 14, y + 76, { color: '#6b7280' });
  ctx.beginPath();
  ctx.roundRect(x + 156, y + 78, 90, 30, 6);
  ctx.fillStyle = '#2563eb';
  ctx.fill();
  text('Pay now', x + 201, y + 93, { weight: 'bold', color: '#ffffff', align: 'center' });
  text(name, x + 2, y + 142, { size: 14, weight: 'bold', color: '#374151', family: 'Menlo, Consolas, monospace' });

  if (name === 'spotlight') spotlight = { marks: marks(x, y), card: [x, y, 260, 120] };
  else annotations.push(...marks(x, y));
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shotmark-gallery-'));
const base = path.join(dir, 'base.png');
fs.writeFileSync(base, canvas.toBuffer('image/png'));
const style = { fontSize: 15, strokeWidth: 3 };
const run = (spec, output) =>
  JSON.parse(
    execFileSync(process.execPath, [here('../bin/shotmark.mjs'), 'annotate', base, '--spec', '-', '-o', output], {
      encoding: 'utf8',
      input: JSON.stringify(spec),
    }),
  );

const main = run({ style, annotations }, path.join(dir, 'main.png'));
const lit = run({ style, crop: spotlight.card, annotations: spotlight.marks }, path.join(dir, 'spotlight.png'));
ctx.drawImage(await loadImage(fs.readFileSync(main.output)), 0, 0);
ctx.save();
ctx.beginPath();
ctx.roundRect(...spotlight.card, 8);
ctx.clip();
ctx.drawImage(await loadImage(fs.readFileSync(lit.output)), spotlight.card[0], spotlight.card[1]);
ctx.restore();
fs.writeFileSync(here('gallery.png'), canvas.toBuffer('image/png'));
fs.rmSync(dir, { recursive: true });

console.log(`wrote ${here('gallery.png')}`);
for (const warning of [...main.warnings, ...lit.warnings]) console.log(`warning: ${warning}`);
