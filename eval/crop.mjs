// Zoom into part of an image:  node crop.mjs <image> <x,y,w,h> <out.png> [zoom]
import fs from 'node:fs';
import { createCanvas, loadImage } from '@napi-rs/canvas';
const [file, region, out, zoomArg] = process.argv.slice(2);
const image = await loadImage(fs.readFileSync(file));
const [x, y, w, h] = region.split(',').map(Number);
const zoom = Number(zoomArg) || Math.max(1, Math.min(6, Math.floor(1400 / w)));
const canvas = createCanvas(Math.round(w * zoom), Math.round(h * zoom));
const ctx = canvas.getContext('2d');
ctx.imageSmoothingEnabled = zoom < 3;
ctx.drawImage(image, x, y, w, h, 0, 0, canvas.width, canvas.height);
fs.writeFileSync(out, canvas.toBuffer('image/png'));
console.log(`${out}: region ${region} of ${image.width}x${image.height}, ${zoom}x`);
