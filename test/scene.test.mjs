import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXIT } from '../src/errors.mjs';
import { intersectionArea } from '../src/geometry.mjs';
import { annotate } from '../src/scene.mjs';
import { HEIGHT, WIDTH, fakeOcr, isReddish, makeImage, pixel } from './helpers.mjs';

const input = makeImage();
const run = (spec) => annotate({ input, spec, ocr: fakeOcr });
const toBox = ([x, y, w, h]) => ({ x, y, w, h });

test('a rect frames its box: stroke outside, content untouched', async () => {
  const { canvas, report } = await run([{ type: 'rect', target: [200, 200, 100, 60], strokeWidth: 4, radius: 0 }]);
  assert.deepEqual(report.annotations[0].box, [200, 200, 100, 60]);
  assert.ok(isReddish(pixel(canvas, 198, 230)), 'left stroke should be red');
  assert.ok(isReddish(pixel(canvas, 250, 262)), 'bottom stroke should be red');
  assert.deepEqual(pixel(canvas, 202, 230).slice(0, 3), [255, 255, 255], 'inside stays white');
  assert.deepEqual(pixel(canvas, 250, 230).slice(0, 3), [255, 255, 255]);
});

test('colour names, hex and per-annotation overrides are honoured', async () => {
  const { canvas } = await run({
    style: { color: 'blue' },
    annotations: [
      { type: 'rect', target: [100, 300, 50, 50], strokeWidth: 6, radius: 0 },
      { type: 'rect', target: [300, 300, 50, 50], strokeWidth: 6, radius: 0, color: '#00ff00' },
    ],
  });
  const [r1, g1, b1] = pixel(canvas, 97, 325);
  assert.ok(b1 > 200 && r1 < 60, `default colour should be blue, got ${[r1, g1, b1]}`);
  assert.deepEqual(pixel(canvas, 297, 325).slice(0, 3), [0, 255, 0]);
});

test('scale converts CSS pixels to image pixels, percentages follow the image', async () => {
  const { report } = await run({
    scale: 2,
    annotations: [
      { type: 'rect', target: [50, 40, 100, 30] },
      { type: 'rect', target: ['25%', '50%', '50%', '10%'] },
    ],
  });
  assert.deepEqual(report.annotations[0].box, [100, 80, 200, 60]);
  assert.deepEqual(report.annotations[1].box, [200, 300, 400, 60]);
});

test('a text target is found, padded, and boxed', async () => {
  const { report } = await run([{ type: 'rect', target: 'Save changes' }]);
  const [x, y, w, h] = report.annotations[0].box;
  assert.ok(x < 600 && y < 500 && x + w > 720 && y + h > 520, 'box must enclose the text with room to spare');
  assert.ok(x > 570 && y > 485, 'but not by much');
});

test('several texts make one box; explicit padding is exact', async () => {
  const { report } = await run([{ type: 'rect', target: { text: ['All Customers', 'Save changes'] }, padding: 0 }]);
  assert.deepEqual(report.annotations[0].box, [100, 100, 620, 420]);
});

test('an arrow aimed at a box stops at its edge, not its centre', async () => {
  const { report, canvas } = await run([
    { type: 'rect', id: 'r', target: [400, 250, 100, 100], strokeWidth: 4 },
    { type: 'arrow', from: [100, 300], to: { ref: 'r' }, strokeWidth: 4 },
  ]);
  const arrow = report.annotations[1];
  assert.deepEqual(arrow.from, [100, 300]);
  assert.equal(arrow.to[1], 300);
  assert.ok(arrow.to[0] < 396 && arrow.to[0] > 380, `tip should sit just left of the box, got x=${arrow.to[0]}`);
  assert.ok(isReddish(pixel(canvas, 250, 300)), 'shaft is drawn');
});

test('an anchor turns a target into a point', async () => {
  const { report } = await run([{ type: 'arrow', from: [100, 100], to: { box: [400, 200, 100, 50], anchor: 'bottom-right', offset: [10, 5] } }]);
  assert.deepEqual(report.annotations[0].to, [510, 255]);
});

test('text sits where its anchor says', async () => {
  const { report } = await run([
    { type: 'text', text: 'Hello', at: [300, 200] },
    { type: 'text', text: 'Hello', at: [300, 400], anchor: 'bottom-right' },
  ]);
  const [a, b] = report.annotations.map((entry) => entry.box);
  assert.deepEqual(a.slice(0, 2), [300, 200]);
  assert.equal(b[0] + b[2], 300);
  assert.equal(b[1] + b[3], 400);
});

test('maxWidth wraps text onto more lines', async () => {
  const long = 'one two three four five six seven eight nine ten';
  const { report } = await run([
    { type: 'text', text: long, at: [10, 10], fontSize: 20 },
    { type: 'text', text: long, at: [10, 200], fontSize: 20, maxWidth: 150 },
  ]);
  const [wide, wrapped] = report.annotations.map((entry) => entry.box);
  assert.ok(wrapped[2] <= 152, `wrapped width ${wrapped[2]} should respect maxWidth`);
  assert.ok(wrapped[3] > wide[3] * 2, 'wrapped text is taller');
});

test('a callout label lands inside the image, clear of its target', async () => {
  for (const target of [[20, 20, 100, 40], [680, 540, 100, 40], [350, 280, 100, 40], [680, 20, 100, 40]]) {
    const { report } = await run([{ type: 'callout', target, text: 'Click here' }]);
    const { box, label, side } = report.annotations[0];
    assert.ok(label[0] >= 0 && label[1] >= 0 && label[0] + label[2] <= WIDTH && label[1] + label[3] <= HEIGHT, `label ${label} outside image`);
    assert.equal(intersectionArea(toBox(label), toBox(box)), 0, `label overlaps target at ${target}`);
    assert.notEqual(side, 'manual');
    assert.equal(report.warnings.length, 0);
  }
});

test('callout labels avoid each other and other marks', async () => {
  const { report } = await run([
    { type: 'callout', target: [300, 200, 80, 30], text: 'First label' },
    { type: 'callout', target: [300, 250, 80, 30], text: 'Second label' },
    { type: 'rect', target: [400, 180, 200, 120] },
  ]);
  const [first, second, rect] = report.annotations;
  assert.equal(intersectionArea(toBox(first.label), toBox(second.label)), 0);
  assert.equal(intersectionArea(toBox(first.label), toBox(rect.box)), 0);
  assert.equal(intersectionArea(toBox(second.label), toBox(rect.box)), 0);
});

test('an explicit side and labelAt are respected', async () => {
  const { report } = await run([
    { type: 'callout', target: [350, 280, 100, 40], text: 'Left', side: 'left' },
    { type: 'callout', target: [350, 280, 100, 40], text: 'Manual', labelAt: [50, 500] },
  ]);
  const [left, manual] = report.annotations;
  assert.ok(left.label[0] + left.label[2] < 350);
  assert.equal(left.side, 'left');
  assert.deepEqual(manual.label.slice(0, 2), [50, 500]);
});

test('redact covers pixels; layering keeps a stroke above a later pixel edit', async () => {
  const { canvas } = await run([
    { type: 'rect', target: [40, 40, 120, 30], strokeWidth: 4, radius: 0 },
    { type: 'redact', target: [30, 30, 140, 50] },
  ]);
  assert.deepEqual(pixel(canvas, 100, 55).slice(0, 3), [0, 0, 0], 'grey block is blacked out');
  assert.ok(isReddish(pixel(canvas, 38, 55)), 'the rect stroke still shows over the redaction');
});

test('blur and pixelate change the region and nothing else', async () => {
  for (const type of ['blur', 'pixelate']) {
    const { canvas } = await run([{ type, target: [100, 30, 120, 50] }]);
    assert.notDeepEqual(pixel(canvas, 158, 55).slice(0, 3), [208, 208, 208], `${type} should smear the block edge`);
    assert.deepEqual(pixel(canvas, 60, 55).slice(0, 3), [208, 208, 208], `${type} must not touch pixels outside`);
  }
});

test('spotlight dims outside the target only', async () => {
  const { canvas } = await run([{ type: 'spotlight', target: [300, 300, 100, 100], radius: 0 }]);
  assert.deepEqual(pixel(canvas, 350, 350).slice(0, 3), [255, 255, 255]);
  assert.ok(pixel(canvas, 600, 100)[0] < 140);
});

test('crop around annotations trims the canvas and reports the region', async () => {
  const { canvas, report } = await run({
    crop: { around: 'annotations', padding: 20 },
    annotations: [{ type: 'rect', target: [300, 200, 100, 60], strokeWidth: 2 }],
  });
  assert.ok(canvas.width < 200 && canvas.height < 160, `expected a tight crop, got ${canvas.width}x${canvas.height}`);
  assert.deepEqual(report.annotations[0].box, [300, 200, 100, 60], 'boxes stay in source coordinates');
  assert.equal(report.crop[2], canvas.width);
});

test('step badges number a target corner', async () => {
  const { report } = await run([
    { type: 'rect', id: 'a', target: [300, 200, 100, 60] },
    { type: 'step', n: 1, target: { ref: 'a' }, size: 30 },
  ]);
  const [x, y, w, h] = report.annotations[1].box;
  assert.equal(w, 30);
  assert.equal(h, 30);
  assert.ok(Math.abs(x + w / 2 - 300) <= 4 && Math.abs(y + h / 2 - 200) <= 4, 'centred on the top-left corner');
});

test('marks outside the image produce a warning, not a failure', async () => {
  const { report } = await run([{ type: 'rect', target: [700, 500, 300, 300] }]);
  assert.match(report.warnings[0], /reaches outside the 800x600 image/);
});

test('a loosely matched text target is reported', async () => {
  const { report } = await run([{ type: 'rect', target: 'Reset API Key Settings' }]);
  assert.match(report.warnings[0], /matched loosely/);
});

const rejects = async (spec, pattern, exit = EXIT.USAGE) => {
  await assert.rejects(run(spec), (error) => {
    assert.equal(error.exit, exit, error.message);
    assert.match(`${error.message}\n${error.hint ?? ''}`, pattern);
    return true;
  });
};

test('bad specs fail loudly and say how to fix them', async () => {
  await rejects([{ type: 'rect', target: [1, 2, 3, 4], colour: 'red' }], /unknown key "colour" - did you mean "color"/);
  await rejects([{ type: 'callout', target: [1, 2, 3, 4], label: 'x' }], /did you mean "text"/);
  await rejects([{ type: 'box', target: [1, 2, 3, 4] }], /unknown type "box"[\s\S]*rect, ellipse/);
  await rejects([{ type: 'rect' }], /needs a "target"/);
  await rejects([{ type: 'rect', target: [1, 2, 3] }], /expected \[x, y, w, h\]/);
  await rejects([{ type: 'rect', target: [1, 2, 3, 4], color: 'redd' }], /is not a colour/);
  await rejects([{ type: 'arrow', from: [1, 1] }], /needs both "from" and "to"/);
  await rejects([{ type: 'arrow', from: [1, 1], to: { ref: 'nope' } }], /no annotation has id "nope"/);
  await rejects([{ type: 'rect', id: 'a', target: { ref: 'a' } }], /loops back to itself/);
  await rejects([{ type: 'rect', id: 'a', target: [1, 1, 5, 5] }, { type: 'rect', id: 'a', target: [1, 1, 5, 5] }], /used twice/);
  await rejects([{ type: 'text', text: 'x', at: 'Save changes' }], /needs an "anchor"/);
  await rejects({ annotations: [], scael: 2 }, /unknown key "scael" - did you mean "scale"/);
  await rejects('nope', /expected a JSON object/);
});

test('every unresolved target is reported in a single run', async () => {
  await rejects(
    [
      { type: 'rect', id: 'a', target: 'Customers' },
      { type: 'step', n: 1, target: { ref: 'a' } },
      { type: 'rect', target: [10, 10, 20, 20] },
      { type: 'redact', target: 'No such label' },
    ],
    /2 targets could not be resolved[\s\S]*annotations\[0\].target: "Customers" matches 2 places[\s\S]*nth 2[\s\S]*annotations\[3\].target: no text matching "No such label"/,
    EXIT.TARGET,
  );
});

test('target problems use their own exit code', async () => {
  await rejects([{ type: 'rect', target: 'Customers' }], /matches 2 places/, EXIT.TARGET);
  await rejects([{ type: 'rect', target: 'No such label' }], /no text matching/, EXIT.TARGET);
});

// A blue button with a white "label" (a plain bar stands in for glyphs), a bare label on the
// page, and OCR boxes that are loose and off-centre the way real ones are.
const controls = makeImage({
  draw(ctx) {
    ctx.fillStyle = '#2563eb';
    ctx.beginPath();
    ctx.roundRect(500, 300, 160, 44, 6);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(540, 316, 80, 12);
    ctx.fillStyle = '#111111';
    ctx.fillRect(300, 452, 100, 10);
  },
});
const controlsOcr = {
  engine: 'fake',
  width: WIDTH,
  height: HEIGHT,
  lines: [
    { text: 'Go', conf: 1, box: [537, 310, 88, 22], tokens: [{ t: 'Go', space: false, box: [537, 310, 88, 22] }] },
    { text: 'Plain', conf: 1, box: [297, 446, 108, 22], tokens: [{ t: 'Plain', space: false, box: [297, 446, 108, 22] }] },
  ],
};
const runControls = (spec) => annotate({ input: controls, spec, ocr: controlsOcr });

test('a text box is tightened to the ink, so padding is even on every side', async () => {
  const { report } = await runControls([
    { type: 'rect', target: 'Plain', padding: 0 },
    { type: 'rect', target: 'Plain' },
  ]);
  assert.deepEqual(report.annotations[0].box, [300, 452, 100, 10]);
  const [x, y, w, h] = report.annotations[1].box;
  const gaps = [300 - x, 452 - y, x + w - 400, y + h - 462];
  assert.ok(gaps.every((gap) => gap === gaps[0] && gap >= 3), `uneven gaps ${gaps}`);
});

test('"fit": "control" frames the whole button with an even gap', async () => {
  const { report } = await runControls([
    { type: 'rect', target: { text: 'Go', fit: 'control' }, padding: 0 },
    { type: 'rect', target: { text: 'Go', fit: 'control' } },
    { type: 'rect', target: { box: [534, 311, 92, 22], fit: 'control' }, padding: 0 },
  ]);
  const [exact, padded, fromBox] = report.annotations.map((entry) => entry.box);
  const near = (actual, expected, slack = 1) => actual.every((value, i) => Math.abs(value - expected[i]) <= slack);
  assert.ok(near(exact, [499, 299, 162, 46]), `button bounds, got ${exact}`);
  assert.ok(near(fromBox, [499, 299, 162, 46]), `a rough box inside the button snaps to it too, got ${fromBox}`);
  assert.deepEqual(padded, [exact[0] - 3, exact[1] - 3, exact[2] + 6, exact[3] + 6]);
  assert.equal(report.warnings.length, 0);
});

test('"fit": "control" on bare page text warns and keeps the text box', async () => {
  const { report } = await runControls([{ type: 'rect', target: { text: 'Plain', fit: 'control' }, padding: 0 }]);
  assert.deepEqual(report.annotations[0].box, [300, 452, 100, 10]);
  assert.match(report.warnings[0], /found no button, field or pill/);
  await assert.rejects(runControls([{ type: 'rect', target: { text: 'Go', fit: 'button' } }]), /fit: expected one of "control"/);
});
