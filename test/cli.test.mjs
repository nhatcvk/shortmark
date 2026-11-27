import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadImage } from '@napi-rs/canvas';
import { makeImage } from './helpers.mjs';

const BIN = fileURLToPath(new URL('../bin/shotmark.mjs', import.meta.url));
const shotmark = (args, input) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', input });

test('annotate writes beside the input by default and never touches it', async () => {
  const image = makeImage();
  const before = fs.readFileSync(image);
  const result = shotmark(['annotate', image, '--spec', '[{"type":"rect","target":[10,10,50,50]}]']);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.output, path.join(path.dirname(image), 'base.annotated.png'));
  assert.ok(fs.existsSync(report.output));
  assert.deepEqual(fs.readFileSync(image), before);
});

test('the spec can come from a file or stdin; output format follows the extension', async () => {
  const image = makeImage();
  const dir = path.dirname(image);
  const specFile = path.join(dir, 'spec.json');
  const spec = '{"annotations":[{"type":"text","text":"Xin chào","at":[20,20]}]}';
  fs.writeFileSync(specFile, spec);

  for (const [args, input, out] of [
    [['--spec', specFile], undefined, path.join(dir, 'a.jpg')],
    [['--spec', '-'], spec, path.join(dir, 'nested', 'b.webp')],
  ]) {
    const result = shotmark(['annotate', image, ...args, '-o', out], input);
    assert.equal(result.status, 0, result.stderr);
    const written = await loadImage(fs.readFileSync(out));
    assert.equal(written.width, 800);
  }
});

test('refuses to overwrite the input unless told to', () => {
  const image = makeImage();
  const refused = shotmark(['annotate', image, '--spec', '[]', '-o', image]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /would replace the input/);
  assert.equal(shotmark(['annotate', image, '--spec', '[]', '-o', image, '--overwrite']).status, 0);
});

test('exit codes separate bad input from missing files', () => {
  const image = makeImage();
  assert.equal(shotmark(['annotate', image, '--spec', '{oops']).status, 2);
  assert.equal(shotmark(['annotate', image]).status, 2);
  assert.equal(shotmark(['annotate', image, '--spec', '[]', '-o', 'out.gif']).status, 2);
  assert.equal(shotmark(['annotate', '/no/such/image.png', '--spec', '[]']).status, 4);
  assert.equal(shotmark(['annotate', image, '--spec', '/no/such/spec.json']).status, 4);
  assert.equal(shotmark(['frobnicate']).status, 2);
  assert.equal(shotmark(['annotate', image, '--bogus']).status, 2);
});

test('grid reports the step it chose and writes an image with rulers', async () => {
  const image = makeImage();
  const out = path.join(path.dirname(image), 'grid.png');
  const result = shotmark(['grid', image, '-o', out]);
  assert.equal(result.status, 0, result.stderr);
  const info = JSON.parse(result.stdout);
  assert.equal(info.step, 100);
  assert.equal(info.zoom, 1);
  const written = await loadImage(fs.readFileSync(out));
  assert.ok(written.width > 800 && written.height > 600, 'rulers add a gutter');

  const zoomed = JSON.parse(shotmark(['grid', image, '--region', '40,40,120,30', '-o', out]).stdout);
  assert.ok(zoomed.zoom > 1);
  assert.equal(shotmark(['grid', image, '--region', '700,500,300,300', '-o', out]).status, 2);
});

test('info, spec and help work without an image', () => {
  const image = makeImage();
  assert.deepEqual(JSON.parse(shotmark(['info', image]).stdout).width, 800);
  const spec = shotmark(['spec']).stdout;
  assert.match(spec, /^# shotmark/);
  assert.doesNotMatch(spec, /^---/, 'front matter is stripped');
  assert.match(shotmark(['help']).stdout, /shotmark annotate <image>/);
});

test('setup installs the skill for the agents it finds, updates it, and removes only its own files', () => {
  const home = fs.mkdtempSync(path.join(path.dirname(makeImage()), 'home-'));
  fs.mkdirSync(path.join(home, '.claude'));
  fs.mkdirSync(path.join(home, '.gemini'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: '' };
  const run = (...args) => spawnSync(process.execPath, [BIN, 'setup', ...args], { encoding: 'utf8', env });
  const claude = path.join(home, '.claude', 'skills', 'shotmark');
  const gemini = path.join(home, '.gemini', 'config', 'skills', 'shotmark');
  const extra = path.join(home, 'elsewhere', 'skills');

  const first = run('--dir', extra);
  assert.equal(first.status, 0, first.stderr);
  for (const dir of [claude, gemini, path.join(extra, 'shotmark')]) {
    assert.match(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), /^---\nname: shotmark\n/);
  }
  assert.ok(!fs.existsSync(path.join(home, '.agents')), 'Codex is not installed here, so nothing is created for it');
  assert.match(run().stdout, /updated/);

  // A link (development checkout) replaces the copy; a foreign folder is left alone.
  assert.match(run('--link').stdout, /relinked/);
  assert.ok(fs.lstatSync(claude).isSymbolicLink());
  fs.rmSync(gemini);
  fs.mkdirSync(gemini);
  fs.writeFileSync(path.join(gemini, 'notes.txt'), 'mine');
  assert.match(run().stdout, /skipped .*did not create/);
  assert.equal(fs.readFileSync(path.join(gemini, 'notes.txt'), 'utf8'), 'mine');

  const removed = run('--uninstall', '--dir', extra);
  assert.equal(removed.status, 0, removed.stderr);
  assert.ok(!fs.existsSync(claude) && !fs.existsSync(path.join(extra, 'shotmark')));
  assert.ok(fs.existsSync(path.join(gemini, 'notes.txt')), 'uninstall never deletes what it did not install');
});
