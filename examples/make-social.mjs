// Builds the GitHub social preview card (1280x640, important content inside the 80px safe border).
// The marks on the mock window are drawn by shotmark itself.
//   node examples/make-social.mjs   ->  assets/social-preview.png
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const W = 1280;
const H = 640;
const FAMILY = '"Helvetica Neue", Arial, sans-serif';
const INK = '#111827';
const RED = '#f5382c';

const canvas = createCanvas(W, H);
const ctx = canvas.getContext('2d');
const text = (value, x, y, { size, weight = 'normal', color = INK, align = 'left' }) => {
  ctx.font = `${weight} ${size}px ${FAMILY}`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.fillText(value, x, y);
  return ctx.measureText(value).width;
};

// Background: white warming to a faint red at the lower right, with a quiet dot grid.
const wash = ctx.createLinearGradient(0, 0, W, H);
wash.addColorStop(0, '#ffffff');
wash.addColorStop(0.55, '#ffffff');
wash.addColorStop(1, '#ffe9e6');
ctx.fillStyle = wash;
ctx.fillRect(0, 0, W, H);
ctx.fillStyle = 'rgba(17, 24, 39, 0.06)';
for (let x = 20; x < W; x += 40) {
  for (let y = 20; y < H; y += 40) {
    ctx.beginPath();
    ctx.arc(x, y, 1.6, 0, Math.PI * 2);
    ctx.fill();
  }
}

// Left column: identity.
const icon = await loadImage(fs.readFileSync(here('../assets/icon.svg')));
ctx.drawImage(icon, 100, 118, 92, 92);
const shot = text('shot', 212, 166, { size: 76, weight: 'bold' });
text('mark', 212 + shot - 2, 166, { size: 76, weight: 'bold', color: RED });

text('Screenshot annotation', 100, 280, { size: 44, weight: 'bold' });
text('for AI coding agents', 100, 334, { size: 44, weight: 'bold' });
text('Boxes, arrows, labels, steps and redaction', 100, 398, { size: 24, color: '#4b5563' });
text('from a JSON spec. No pixel guessing.', 100, 430, { size: 24, color: '#4b5563' });

let chipX = 100;
for (const agent of ['Claude Code', 'Codex', 'Antigravity']) {
  ctx.font = `bold 19px ${FAMILY}`;
  const width = ctx.measureText(agent).width + 34;
  ctx.beginPath();
  ctx.roundRect(chipX, 482, width, 42, 21);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.strokeStyle = '#d1d5db';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  text(agent, chipX + width / 2, 504, { size: 19, weight: 'bold', color: '#374151', align: 'center' });
  chipX += width + 12;
}

// Right column: a mock app window for shotmark to mark up.
const win = { x: 668, y: 122, w: 512, h: 396 };
ctx.save();
ctx.shadowColor = 'rgba(17, 24, 39, 0.18)';
ctx.shadowBlur = 40;
ctx.shadowOffsetY = 14;
ctx.beginPath();
ctx.roundRect(win.x, win.y, win.w, win.h, 16);
ctx.fillStyle = '#ffffff';
ctx.fill();
ctx.restore();
ctx.strokeStyle = '#e5e7eb';
ctx.lineWidth = 1.5;
ctx.beginPath();
ctx.roundRect(win.x, win.y, win.w, win.h, 16);
ctx.stroke();
ctx.save();
ctx.beginPath();
ctx.roundRect(win.x, win.y, win.w, win.h, 16);
ctx.clip();
ctx.fillStyle = '#f3f4f6';
ctx.fillRect(win.x, win.y, win.w, 46);
ctx.restore();
['#f87171', '#fbbf24', '#34d399'].forEach((color, i) => {
  ctx.beginPath();
  ctx.arc(win.x + 28 + i * 22, win.y + 23, 6.5, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
});

text('Invoice #1042', win.x + 36, win.y + 100, { size: 30, weight: 'bold' });
text('Total due', win.x + 36, win.y + 160, { size: 23, color: '#374151' });
text('$240.00', win.x + 160, win.y + 160, { size: 23, weight: 'bold' });
text('Send receipt to', win.x + 36, win.y + 214, { size: 21, color: '#6b7280' });
text('jane@example.com', win.x + 190, win.y + 214, { size: 21, color: '#374151' });
const button = [win.x + 312, win.y + 296, 164, 56];
ctx.beginPath();
ctx.roundRect(...button, 10);
ctx.fillStyle = '#2563eb';
ctx.fill();
text('Pay now', button[0] + button[2] / 2, button[1] + button[3] / 2, { size: 23, weight: 'bold', color: '#ffffff', align: 'center' });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shotmark-social-'));
const base = path.join(dir, 'base.png');
fs.writeFileSync(base, canvas.toBuffer('image/png'));
const spec = {
  style: { strokeWidth: 5, fontSize: 27 },
  annotations: [
    { type: 'highlight', target: [win.x + 28, win.y + 143, 232, 34] },
    { type: 'redact', target: [win.x + 184, win.y + 198, 192, 32], radius: 4 },
    { type: 'callout', id: 'pay', target: button, padding: 7, text: 'Click to pay', side: 'left', distance: 72 },
    { type: 'step', n: 1, target: { ref: 'pay' }, size: 44 },
  ],
};
const report = JSON.parse(
  execFileSync(process.execPath, [here('../bin/shotmark.mjs'), 'annotate', base, '--spec', '-', '-o', here('../assets/social-preview.png')], {
    encoding: 'utf8',
    input: JSON.stringify(spec),
  }),
);
fs.rmSync(dir, { recursive: true });
console.log(`wrote ${report.output} (${fs.statSync(report.output).size} bytes)`);
for (const warning of report.warnings) console.log(`warning: ${warning}`);
