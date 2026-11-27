// Runs every case through the shotmark CLI and checks the result against the page's ground truth.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CASES } from './cases.mjs';
const E = path.dirname(new URL(import.meta.url).pathname);
const BIN = path.join(E, '..', 'bin', 'shotmark.mjs');
const only = process.argv.slice(2);
const overlap = (a, b) => Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]));
const fmt = (n) => Math.round(n * 10) / 10;
const results = [];
fs.mkdirSync(`${E}/out`, { recursive: true });
for (const c of CASES) {
  if (only.length && !only.some((o) => c.id.startsWith(o))) continue;
  const gtFile = `${E}/shots/${c.page}.rects.json`;
  const gt = fs.existsSync(gtFile) ? JSON.parse(fs.readFileSync(gtFile, 'utf8')) : null;
  const d = gt?.dpr ?? 1;
  const px = (key) => { const r = gt.targets[key]; if (!r) throw new Error(`${c.id}: no ground truth "${key}"`); return r.map((v) => v * d); };
  const subst = (v) => {
    if (typeof v === 'string' && v.startsWith('@css:')) return gt.targets[v.slice(5)].map((n) => Math.round(n));
    if (typeof v === 'string' && v.startsWith('@')) return px(v.slice(1)).map((n) => Math.round(n));
    if (Array.isArray(v)) return v.map(subst);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x)]));
    return v;
  };
  const image = c.image ?? `${E}/shots/${c.page}.png`;
  const out = `${E}/out/${c.id}.png`;
  const run = spawnSync(process.execPath, [BIN, 'annotate', image, '--spec', '-', '-o', out], { encoding: 'utf8', input: JSON.stringify(subst(c.spec)) });
  const res = { id: c.id, page: c.page, ask: c.ask, image, output: out, exit: run.status, problems: [], warnings: [] };
  results.push(res);
  if (run.status !== 0) { res.problems.push(`exit ${run.status}: ${run.stderr.trim().split('\n').slice(0, 6).join(' | ')}`); continue; }
  const report = JSON.parse(run.stdout);
  res.warnings = report.warnings;
  fs.writeFileSync(`${E}/out/${c.id}.json`, JSON.stringify(report, null, 1));
  const k = Math.min(4, Math.max(1, report.source.width / 1400));
  for (const check of c.checks ?? []) {
    const ann = report.annotations[check.a];
    let [key, kind] = ['frame', 'covers', 'inside', 'contains', 'tip', 'tail', 'coversText'].filter((n) => check[n]).map((n) => [check[n], n])[0];
    let el;
    if (kind === 'coversText') {
      const hit = gt.texts.find((t) => t.t === key);
      if (!hit) throw new Error(`${c.id}: no page text "${key}"`);
      el = hit.box.map((v) => v * d);
      kind = 'covers';
    } else el = px(key);
    const b = ann.box;
    if (kind === 'tip' || kind === 'tail') {
      const p = kind === 'tip' ? ann.to : ann.from;
      const dx = Math.max(el[0] - p[0], 0, p[0] - (el[0] + el[2]));
      const dy = Math.max(el[1] - p[1], 0, p[1] - (el[1] + el[3]));
      const dist = Math.hypot(dx, dy);
      if (dist > 14 * k) res.problems.push(`#${check.a} arrow ${kind} is ${fmt(dist)}px from ${key} (limit ${fmt(14 * k)})`);
      continue;
    }
    const gaps = [el[0] - b[0], el[1] - b[1], b[0] + b[2] - (el[0] + el[2]), b[1] + b[3] - (el[1] + el[3])]; // left top right bottom; + = box is outside the element
    const g = gaps.map(fmt).join('/');
    if (kind === 'frame') {
      // An element flush with the edge of the picture cannot have a gap on that side.
      const W = report.source.width, H = report.source.height;
      const flush = [el[0] < 6 * d, el[1] < 6 * d, el[0] + el[2] > W - 6 * d, el[1] + el[3] > H - 6 * d];
      const real = gaps.filter((_, i) => !flush[i]);
      const limit = Math.max(9 * k, 5 * d);
      if (Math.min(...real) < -1.5 * d) res.problems.push(`#${check.a} frame cuts into ${key}: gaps L/T/R/B ${g}`);
      else if (Math.max(...real) > limit) res.problems.push(`#${check.a} frame is loose around ${key}: gaps ${g} (limit ${fmt(limit)})`);
      else if (Math.max(...real) - Math.min(...real) > Math.max(3.5 * k, 1.5 * d)) res.problems.push(`#${check.a} frame padding uneven around ${key}: gaps ${g}`);
      continue;
    }
    if (kind === 'frame') {
      if (Math.min(...gaps) < -1.5 * d) res.problems.push(`#${check.a} frame cuts into ${key}: gaps L/T/R/B ${g}`);
      else if (Math.max(...gaps) > 9 * k) res.problems.push(`#${check.a} frame is loose around ${key}: gaps ${g} (limit ${fmt(9 * k)})`);
      else if (Math.max(...gaps) - Math.min(...gaps) > 3.5 * k) res.problems.push(`#${check.a} frame padding uneven around ${key}: gaps ${g}`);
    } else if (kind === 'covers' || kind === 'contains') {
      // A text rectangle from the DOM is the line box, taller than the ink: allow for the leading.
      const lead = check.coversText ? el[3] * 0.22 : 0;
      if (Math.min(gaps[0], gaps[2]) < -1.5 * d || Math.min(gaps[1], gaps[3]) < -1.5 * d - lead) res.problems.push(`#${check.a} does not fully ${kind === 'covers' ? 'cover' : 'contain'} ${key}: gaps ${g}`);
    } else if (kind === 'inside') {
      const slack = (check.loose ?? 2) * d;
      if (Math.max(...gaps) > slack) res.problems.push(`#${check.a} extends outside ${key}: gaps ${g}`);
    }
  }
  if (gt) {
    // Labels and badges must not sit on top of page text or controls.
    const crop = report.crop ?? null;
    for (const ann of report.annotations) {
      const boxes = [];
      if (ann.label) boxes.push(['label', ann.label]);
      if (ann.type === 'text') boxes.push(['text', ann.box]);
      if (ann.type === 'step') {
        // A badge is a disc: test the square inscribed in it, so a corner of its box does not count.
        const m = ann.box[2] * 0.15;
        boxes.push(['badge', [ann.box[0] + m, ann.box[1] + m, ann.box[2] - m * 2, ann.box[3] - m * 2]]);
      }
      for (const [what, box] of boxes) {
        const hits = gt.texts.filter((t) => overlap(box, t.box.map((v) => v * d)) > 6 * d * d).map((t) => t.t);
        if (hits.length) res.problems.push(`#${ann.index} ${what} covers page text: ${[...new Set(hits)].slice(0, 3).map((t) => JSON.stringify(t)).join(', ')}`);
        // Straddling the edge of a control (half on a button, half off) reads as a mistake.
        const onControls = gt.controls.map((r) => r.map((v) => v * d)).filter((r) => overlap(box, r) > 6 * d * d);
        if (what !== 'badge' && onControls.length && !hits.length) res.problems.push(`#${ann.index} ${what} sits on ${onControls.length} control(s)`);
        const inside = box[0] >= 0 && box[1] >= 0 && box[0] + box[2] <= report.source.width && box[1] + box[3] <= report.source.height;
        if (!inside) res.problems.push(`#${ann.index} ${what} is partly off the image`);
      }
    }
  }
}
fs.writeFileSync(`${E}/results.json`, JSON.stringify(results, null, 1));
// The list a reviewing agent works from (see JUDGE.md): what was asked, and the picture that came out.
const judged = CASES.filter((c) => fs.existsSync(`${E}/out/${c.id}.png`)).map((c) => ({
  id: c.id,
  request: c.ask,
  original: `${E}/shots/${c.page}.png`,
  annotated: `${E}/out/${c.id}.png`,
}));
fs.writeFileSync(`${E}/judge.json`, JSON.stringify(judged, null, 1));
let bad = 0;
for (const r of results) {
  const flag = r.problems.length ? 'FAIL' : r.warnings.length ? 'warn' : 'ok  ';
  if (r.problems.length) bad++;
  console.log(`${flag} ${r.id.padEnd(3)} ${r.page}`);
  for (const p of r.problems) console.log(`       x ${p}`);
  for (const w of r.warnings) console.log(`       ! ${w.slice(0, 230)}`);
}
console.log(`\n${results.length - bad}/${results.length} cases pass the ground-truth checks`);
