// Draws one small mock card per annotation type and marks each with shotmark,
// using literal coordinates only (so it runs on any platform).
//   node examples/make-gallery.mjs   ->  examples/types/<type>.png
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
// The README shows each picture about 220 px wide, so draw at 2x to stay sharp on a retina screen.
const SCALE = 2;
const MARGIN = 16;
const CARD_W = 260;
const CARD_H = 120;
const TILE_W = CARD_W + MARGIN * 2;
const TILE_H = CARD_H + MARGIN * 2;

// Each entry: the type, and its marks for a card whose top-left corner is (x, y).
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

const drawCard = () => {
  const canvas = createCanvas(TILE_W * SCALE, TILE_H * SCALE);
  const ctx = canvas.getContext('2d');
  ctx.scale(SCALE, SCALE);
  const text = (value, x, y, { size = 13, weight = 'normal', color = '#1f2937', align = 'left' } = {}) => {
    ctx.font = `${weight} ${size}px "Helvetica Neue", Arial, sans-serif`;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    ctx.fillText(value, x, y);
  };
  const x = MARGIN;
  const y = MARGIN;

  ctx.fillStyle = '#f3f4f6';
  ctx.fillRect(0, 0, TILE_W, TILE_H);
  ctx.beginPath();
  ctx.roundRect(x, y, CARD_W, CARD_H, 8);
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
  return canvas;
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shotmark-gallery-'));
const base = path.join(dir, 'base.png');
fs.writeFileSync(base, drawCard().toBuffer('image/png'));
fs.mkdirSync(here('types'), { recursive: true });

const warnings = [];
for (const [name, marks] of TILES) {
  const marked = path.join(dir, `${name}.png`);
  const spec = { scale: SCALE, style: { fontSize: 15, strokeWidth: 3 }, annotations: marks(MARGIN, MARGIN) };
  const result = JSON.parse(
    execFileSync(process.execPath, [here('../bin/shotmark.mjs'), 'annotate', base, '--spec', '-', '-o', marked], {
      encoding: 'utf8',
      input: JSON.stringify(spec),
    }),
  );
  warnings.push(...result.warnings.map((warning) => `${name}: ${warning}`));

  // Round the corners, so the tile sits well on a light or a dark page.
  const tile = createCanvas(TILE_W * SCALE, TILE_H * SCALE);
  const ctx = tile.getContext('2d');
  ctx.beginPath();
  ctx.roundRect(0, 0, tile.width, tile.height, 10 * SCALE);
  ctx.clip();
  ctx.drawImage(await loadImage(fs.readFileSync(marked)), 0, 0);
  fs.writeFileSync(here(`types/${name}.png`), tile.toBuffer('image/png'));
}
fs.rmSync(dir, { recursive: true });

console.log(`wrote ${TILES.length} images to ${here('types')}`);
for (const warning of warnings) console.log(`warning: ${warning}`);
