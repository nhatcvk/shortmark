// Draws a made-up admin screen (examples/demo.png) and annotates it with
// examples/demo.spec.json, so the README has a picture that is not anyone's real data.
//   node examples/make-demo.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const W = 1280;
const H = 760;
const canvas = createCanvas(W, H);
const ctx = canvas.getContext('2d');
const font = (size, weight = 'normal') => `${weight} ${size}px "Helvetica Neue", Arial, sans-serif`;
const text = (value, x, y, { size = 15, weight = 'normal', color = '#1f2937', align = 'left' } = {}) => {
  ctx.font = font(size, weight);
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.fillText(value, x, y);
};
const panel = (x, y, w, h, { fill = '#ffffff', stroke = '#e5e7eb', radius = 8 } = {}) => {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, radius);
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
};

ctx.fillStyle = '#f3f4f6';
ctx.fillRect(0, 0, W, H);

// sidebar
ctx.fillStyle = '#111827';
ctx.fillRect(0, 0, 220, H);
text('Northwind Admin', 24, 40, { size: 18, weight: 'bold', color: '#ffffff' });
['Dashboard', 'Orders', 'Customers', 'Catalog', 'Promotions', 'Reports', 'Settings'].forEach((item, i) => {
  const y = 100 + i * 48;
  if (item === 'Settings') panel(12, y - 20, 196, 40, { fill: '#1f2937', stroke: null, radius: 6 });
  text(item, 32, y, { color: item === 'Settings' ? '#ffffff' : '#9ca3af' });
});

// header
ctx.fillStyle = '#ffffff';
ctx.fillRect(220, 0, W - 220, 64);
ctx.fillStyle = '#e5e7eb';
ctx.fillRect(220, 64, W - 220, 1);
text('Settings / Public holidays', 252, 32, { size: 17, weight: 'bold' });
text('morgan@northwind.example', W - 32, 32, { size: 14, color: '#6b7280', align: 'right' });

// toolbar
panel(252, 92, 300, 40);
text('Search holidays', 268, 112, { color: '#9ca3af' });
panel(568, 92, 96, 40);
text('Filters', 616, 112, { align: 'center' });
panel(W - 32 - 170, 92, 170, 40, { fill: '#2563eb', stroke: null });
text('Add holiday', W - 32 - 85, 112, { weight: 'bold', color: '#ffffff', align: 'center' });

// table
panel(252, 156, W - 284, 500);
const columns = [
  ['Date', 276],
  ['Name', 440],
  ['Region', 760],
  ['Status', 940],
  ['', 1150],
];
ctx.fillStyle = '#f9fafb';
ctx.fillRect(253, 157, W - 286, 44);
columns.forEach(([label, x]) => text(label, x, 179, { size: 13, weight: 'bold', color: '#6b7280' }));
const rows = [
  ['2027-01-01', 'New Year', 'All regions', 'Active'],
  ['2027-02-06', 'Lunar New Year', 'North, Central', 'Active'],
  ['2027-04-26', 'Founders Day', 'All regions', 'Draft'],
  ['2027-05-01', 'Labour Day', 'All regions', 'Active'],
  ['2027-09-02', 'National Day', 'All regions', 'Active'],
  ['2027-10-18', 'Harvest Festival', 'South', 'Inactive'],
  ['2027-12-25', 'Winter Break', 'All regions', 'Active'],
];
rows.forEach(([date, name, region, status], i) => {
  const y = 201 + i * 56;
  ctx.fillStyle = '#e5e7eb';
  ctx.fillRect(253, y, W - 286, 1);
  text(date, 276, y + 28, { color: '#374151' });
  text(name, 440, y + 28, { weight: 'bold' });
  text(region, 760, y + 28, { color: '#374151' });
  const tone = { Active: ['#dcfce7', '#166534'], Draft: ['#fef9c3', '#854d0e'], Inactive: ['#f3f4f6', '#6b7280'] }[status];
  panel(928, y + 14, 84, 28, { fill: tone[0], stroke: null, radius: 14 });
  text(status, 970, y + 28, { size: 13, weight: 'bold', color: tone[1], align: 'center' });
  text('Edit', 1150, y + 28, { color: '#2563eb' });
});
text('Showing 7 of 12 holidays', 276, 632, { size: 13, color: '#6b7280' });
text('Deleting a holiday cannot be undone. Set it to Inactive instead.', 252, 692, { size: 14, color: '#6b7280' });

fs.writeFileSync(here('demo.png'), canvas.toBuffer('image/png'));

const out = execFileSync(
  process.execPath,
  [here('../bin/shotmark.mjs'), 'annotate', here('demo.png'), '--spec', here('demo.spec.json'), '-o', here('demo.annotated.png')],
  { encoding: 'utf8' },
);
const report = JSON.parse(out);
console.log(`wrote ${report.output}`);
for (const warning of report.warnings) console.log(`warning: ${warning}`);

// The same screen with pixel rulers, magnified around one control: what `shotmark grid` gives an agent.
const grid = JSON.parse(
  execFileSync(process.execPath, [here('../bin/shotmark.mjs'), 'grid', here('demo.png'), '--region', '1040,70,230,84', '-o', here('demo.grid.png')], {
    encoding: 'utf8',
  }),
);
console.log(`wrote ${grid.output}`);
