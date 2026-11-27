import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';

export const WIDTH = 800;
export const HEIGHT = 600;

/** A plain white PNG with one grey block, written to a fresh temp dir. */
export function makeImage({ width = WIDTH, height = HEIGHT, draw } = {}) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#d0d0d0';
  ctx.fillRect(40, 40, 120, 30);
  draw?.(ctx);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shotmark-test-'));
  const file = path.join(dir, 'base.png');
  fs.writeFileSync(file, canvas.toBuffer('image/png'));
  return file;
}

const line = (text, x, y, w, h) => {
  // Split evenly by character count: close enough for tests that only need word-level boxes.
  const words = text.split(' ');
  const perChar = w / text.length;
  let cursor = 0;
  const tokens = words.map((word, i) => {
    const token = { t: word, space: i > 0, box: [x + cursor * perChar, y, word.length * perChar, h] };
    cursor += word.length + 1;
    return token;
  });
  return { text, conf: 1, box: [x, y, w, h], tokens };
};

/** Stand-in for the Vision helper's output, so tests run without OCR. */
export const fakeOcr = {
  engine: 'fake',
  width: WIDTH,
  height: HEIGHT,
  lines: [
    line('Customers', 100, 20, 120, 20),
    line('All Customers', 100, 100, 130, 16),
    line('All Customers - Read Only', 100, 140, 250, 16),
    line('Customers', 10, 400, 64, 14),
    line('Reset APl Key Settings', 300, 200, 260, 16),
    line('Save changes', 600, 500, 120, 20),
    line('Edit', 700, 100, 28, 14),
    line('Edit', 700, 140, 28, 14),
    line('Edit', 700, 180, 28, 14),
  ],
};

export function pixel(canvas, x, y) {
  return [...canvas.getContext('2d').getImageData(Math.round(x), Math.round(y), 1, 1).data];
}

export const isReddish = ([r, g, b]) => r > 200 && g < 110 && b < 110;
