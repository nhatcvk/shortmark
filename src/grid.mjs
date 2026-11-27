import fs from 'node:fs';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { ioError, usageError } from './errors.mjs';
import { clamp } from './geometry.mjs';
import { fontString } from './text.mjs';

const NICE_STEPS = [5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000];

/**
 * A copy of the image (or of one region, magnified) with labelled rulers and
 * grid lines in ORIGINAL image pixels, so a model can read coordinates off it
 * instead of estimating them from a downscaled view.
 */
export async function renderGrid({ input, step, region }) {
  let image;
  try {
    image = await loadImage(fs.readFileSync(input));
  } catch (error) {
    throw ioError(`cannot read image ${input}: ${error.message}`);
  }

  const view = region ?? { x: 0, y: 0, w: image.width, h: image.height };
  if (view.w <= 0 || view.h <= 0 || view.x < 0 || view.y < 0 || view.x + view.w > image.width || view.y + view.h > image.height) {
    throw usageError(`--region ${[view.x, view.y, view.w, view.h].join(',')} is not inside the ${image.width}x${image.height} image`);
  }

  const longest = Math.max(view.w, view.h);
  // Magnify small regions so their pixels are easy to tell apart; never shrink.
  const zoom = region ? clamp(Math.floor(1400 / longest), 1, 8) : 1;
  const gridStep = step ?? NICE_STEPS.find((candidate) => longest / candidate <= 14) ?? 2000;
  if (!(gridStep > 0)) throw usageError('--step must be a positive number');

  const drawnW = view.w * zoom;
  const drawnH = view.h * zoom;
  const fontSize = Math.max(12, Math.round(Math.max(drawnW, drawnH) / 105));
  const gutter = Math.round(fontSize * 3.4);
  const canvas = createCanvas(drawnW + gutter * 2, drawnH + gutter * 2);
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#16161a';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingEnabled = zoom === 1;
  ctx.drawImage(image, view.x, view.y, view.w, view.h, gutter, gutter, drawnW, drawnH);

  const first = (origin) => Math.ceil(origin / gridStep) * gridStep;
  const lineWidth = Math.max(1, Math.round(fontSize / 12));
  const major = (value) => (value / gridStep) % 2 === 0;
  ctx.font = fontString({ fontSize, bold: true });
  ctx.textBaseline = 'middle';

  const drawLine = (x1, y1, x2, y2, strong) => {
    // Dark underlay then a bright line: visible on both light and dark screenshots.
    ctx.lineWidth = lineWidth + 2;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.28)';
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.lineWidth = lineWidth;
    ctx.strokeStyle = strong ? 'rgba(255, 45, 200, 0.9)' : 'rgba(0, 215, 255, 0.75)';
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  };

  for (let x = first(view.x); x <= view.x + view.w; x += gridStep) {
    const px = gutter + (x - view.x) * zoom;
    drawLine(px, gutter, px, gutter + drawnH, major(x));
    ctx.fillStyle = major(x) ? '#ff7ad9' : '#7fe6ff';
    ctx.textAlign = 'center';
    ctx.fillText(String(x), px, gutter / 2);
    ctx.fillText(String(x), px, gutter + drawnH + gutter / 2);
  }
  for (let y = first(view.y); y <= view.y + view.h; y += gridStep) {
    const py = gutter + (y - view.y) * zoom;
    drawLine(gutter, py, gutter + drawnW, py, major(y));
    ctx.fillStyle = major(y) ? '#ff7ad9' : '#7fe6ff';
    ctx.textAlign = 'right';
    ctx.fillText(String(y), gutter - fontSize * 0.35, py);
    ctx.textAlign = 'left';
    ctx.fillText(String(y), gutter + drawnW + fontSize * 0.35, py);
  }

  // Coordinates repeated inside the picture, so the middle of a large image is not a long way from a ruler.
  ctx.font = fontString({ fontSize: Math.round(fontSize * 0.82), bold: true });
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  for (let x = first(view.x); x < view.x + view.w; x += gridStep) {
    for (let y = first(view.y); y < view.y + view.h; y += gridStep) {
      if (!major(x) || !major(y)) continue;
      const label = `${x},${y}`;
      const px = gutter + (x - view.x) * zoom + lineWidth + 2;
      const py = gutter + (y - view.y) * zoom + lineWidth + 2;
      const width = ctx.measureText(label).width;
      if (px + width > gutter + drawnW || py + fontSize > gutter + drawnH) continue;
      ctx.fillStyle = 'rgba(0, 0, 0, 0.62)';
      ctx.fillRect(px - 2, py - 1, width + 4, Math.round(fontSize * 0.82) + 4);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(label, px, py + 1);
    }
  }

  return {
    canvas,
    info: {
      image: { width: image.width, height: image.height },
      region: [view.x, view.y, view.w, view.h],
      step: gridStep,
      zoom,
    },
  };
}
