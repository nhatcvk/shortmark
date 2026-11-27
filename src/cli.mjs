import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadImage } from '@napi-rs/canvas';
import { EXIT, ShotmarkError, ioError, usageError } from './errors.mjs';
import { renderGrid } from './grid.mjs';
import { ensureOcrHelper, matchText, ocrStatus, runOcr, similarLines } from './ocr.mjs';
import { annotate } from './scene.mjs';
import { setup } from './setup.mjs';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));

const HELP = `shotmark - annotate screenshots from a JSON spec (boxes, arrows, text, callouts, steps, redaction)

usage:
  shotmark annotate <image> --spec <file | - | '{json}'> [-o <out>] [--overwrite]
  shotmark locate   <image> [text ...] [--lang vi-VN,en-US] [--json]
  shotmark grid     <image> [-o <out>] [--step <px>] [--region x,y,w,h]
  shotmark info     <image>
  shotmark spec                 print the full spec reference
  shotmark setup [--link] [--dir <skills-dir>] [--uninstall]
                                register the skill with Claude Code / Codex / Antigravity, build the OCR helper
  shotmark doctor [--build]     check the setup; --build compiles the OCR helper

typical loop:
  1. shotmark locate shot.png "Save"        find what to point at (or: shotmark grid shot.png)
  2. shotmark annotate shot.png --spec '{"annotations":[{"type":"callout","target":"Save","text":"Click here"}]}'
  3. look at the output image, adjust, repeat

exit codes: 0 ok, 2 bad spec or arguments, 3 a text target was not found or is ambiguous, 4 cannot read/write a file
`;

const print = (text) => process.stdout.write(`${text}\n`);

function requireImage(positionals, command) {
  const image = positionals[0];
  if (!image) throw usageError(`${command}: which image?`, `usage: shotmark ${command} <image> ...`);
  if (!fs.existsSync(image)) throw ioError(`no such file: ${image}`);
  return path.resolve(image);
}

async function save(canvas, output) {
  const ext = path.extname(output).toLowerCase();
  const format = { '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.webp': 'webp' }[ext];
  if (!format) throw usageError(`cannot write "${ext || output}": use .png, .jpg or .webp`);
  try {
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, format === 'png' ? await canvas.encode('png') : await canvas.encode(format, 92));
  } catch (error) {
    throw ioError(`cannot write ${output}: ${error.message}`);
  }
}

function readSpec(source) {
  if (source === undefined) {
    throw usageError('annotate: missing --spec', "pass a JSON file, '-' for stdin, or the JSON itself. `shotmark spec` prints the format.");
  }
  let text;
  let origin;
  const trimmed = source.trim();
  if (source === '-') {
    text = fs.readFileSync(0, 'utf8');
    origin = 'stdin';
  } else if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    text = source;
    origin = '--spec';
  } else {
    try {
      text = fs.readFileSync(source, 'utf8');
    } catch (error) {
      throw ioError(`cannot read spec file ${source}: ${error.message}`);
    }
    origin = source;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw usageError(`${origin} is not valid JSON: ${error.message}`);
  }
}

async function commandAnnotate(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      spec: { type: 'string', short: 's' },
      output: { type: 'string', short: 'o' },
      overwrite: { type: 'boolean' },
    },
  });
  const input = requireImage(positionals, 'annotate');
  const spec = readSpec(values.spec);
  const parsed = path.parse(input);
  const output = path.resolve(values.output ?? path.join(parsed.dir, `${parsed.name}.annotated.png`));
  if (output === input && !values.overwrite) {
    throw usageError('the output would replace the input image', 'choose another -o path, or pass --overwrite if that is intended');
  }

  const { canvas, report } = await annotate({ input, spec });
  await save(canvas, output);
  print(JSON.stringify({ ok: true, output, ...report }, null, 2));
}

const formatBox = (box) => `[${[box.x, box.y, box.w, box.h].map(Math.round).join(', ')}]`;

async function commandLocate(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      lang: { type: 'string' },
      json: { type: 'boolean' },
      exact: { type: 'boolean' },
    },
  });
  const input = requireImage(positionals, 'locate');
  const queries = positionals.slice(1);
  const ocr = runOcr(input, { lang: values.lang?.split(',') });
  const lineBox = (line) => ({ x: line.box[0], y: line.box[1], w: line.box[2], h: line.box[3] });

  if (!queries.length) {
    const lines = [...ocr.lines].sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);
    if (values.json) {
      print(JSON.stringify({ width: ocr.width, height: ocr.height, lines: lines.map((l) => ({ text: l.text, box: l.box.map(Math.round), conf: l.conf })) }));
    } else {
      print(`# ${ocr.width}x${ocr.height}, ${lines.length} text lines - box is [x, y, w, h] in image pixels`);
      for (const line of lines) print(`${formatBox(lineBox(line)).padEnd(24)} ${JSON.stringify(line.text)}`);
    }
    return;
  }

  let missing = 0;
  const results = queries.map((query) => {
    const matches = matchText(ocr, query, { match: values.exact ? 'exact' : 'contains' }).sort(
      (a, b) => a.box.y - b.box.y || a.box.x - b.box.x,
    );
    if (!matches.length) missing++;
    return { query, matches, similar: matches.length ? [] : similarLines(ocr, query) };
  });

  if (values.json) {
    print(
      JSON.stringify({
        width: ocr.width,
        height: ocr.height,
        results: results.map((r) => ({
          query: r.query,
          matches: r.matches.map((m, i) => ({ nth: i + 1, box: [m.box.x, m.box.y, m.box.w, m.box.h].map(Math.round), line: m.line, kind: m.kind })),
          similar: r.similar.map((l) => ({ text: l.text, box: l.box.map(Math.round) })),
        })),
      }),
    );
  } else {
    for (const result of results) {
      if (!result.matches.length) {
        print(`${JSON.stringify(result.query)}: not found`);
        for (const line of result.similar) print(`  similar: ${formatBox(lineBox(line))} ${JSON.stringify(line.text)}`);
        continue;
      }
      print(`${JSON.stringify(result.query)}: ${result.matches.length} match${result.matches.length > 1 ? 'es - disambiguate with "nth", "near" or "within"' : ''}`);
      result.matches.forEach((m, i) => {
        const context = m.line.toLowerCase() === result.query.toLowerCase() ? '' : `  in ${JSON.stringify(m.line)}`;
        print(`  nth ${i + 1}: ${formatBox(m.box)}${m.kind === 'fuzzy' ? '  (loose match)' : ''}${context}`);
      });
    }
  }
  if (missing) process.exitCode = EXIT.TARGET;
}

async function commandGrid(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      output: { type: 'string', short: 'o' },
      step: { type: 'string' },
      region: { type: 'string' },
    },
  });
  const input = requireImage(positionals, 'grid');
  let region;
  if (values.region) {
    const parts = values.region.split(',').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) throw usageError('--region expects x,y,w,h in image pixels');
    region = { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
  }
  const step = values.step === undefined ? undefined : Number(values.step);
  if (step !== undefined && !(step > 0)) throw usageError('--step expects a positive number of pixels');

  const { canvas, info } = await renderGrid({ input, step, region });
  const output = path.resolve(
    values.output ?? path.join(os.tmpdir(), 'shotmark', `${path.parse(input).name}.grid${region ? `-${values.region.replaceAll(',', '_')}` : ''}.png`),
  );
  await save(canvas, output);
  print(
    JSON.stringify(
      {
        ok: true,
        output,
        ...info,
        note: 'Ruler numbers and x,y tags are ORIGINAL image pixels - use them as-is in a spec. Pass --region x,y,w,h to magnify an area.',
      },
      null,
      2,
    ),
  );
}

async function commandInfo(argv) {
  const { positionals } = parseArgs({ args: argv, allowPositionals: true, options: {} });
  const input = requireImage(positionals, 'info');
  let image;
  try {
    image = await loadImage(fs.readFileSync(input));
  } catch (error) {
    throw ioError(`cannot read image ${input}: ${error.message}`);
  }
  print(JSON.stringify({ path: input, width: image.width, height: image.height, bytes: fs.statSync(input).size }, null, 2));
}

function commandSpec() {
  const skill = fs.readFileSync(path.join(PACKAGE_ROOT, 'skill', 'SKILL.md'), 'utf8');
  print(skill.replace(/^---\n[\s\S]*?\n---\n+/, '').trimEnd());
}

function commandSetup(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      link: { type: 'boolean' },
      uninstall: { type: 'boolean' },
      dir: { type: 'string', multiple: true },
    },
  });
  const { results, ocr, agentsFound } = setup({ link: values.link, uninstall: values.uninstall, dirs: values.dir ?? [] });

  print(values.uninstall ? 'Removing the shotmark skill' : 'Skill');
  for (const result of results) {
    print(`  ${result.status.padEnd(9)} ${result.dest}${result.detail ? `  (${result.detail})` : ''}  [${result.agent}]`);
  }
  if (!results.length) {
    print(
      values.uninstall
        ? '  nothing to remove'
        : agentsFound
          ? '  nothing to do'
          : '  no agent found (looked for ~/.claude, ~/.codex, ~/.gemini). Pass --dir <skills-dir>, or point your agent at `shotmark spec`.',
    );
  }
  if (ocr) {
    print('Text targets (OCR)');
    print(`  ${ocr.ok ? 'ok       ' : 'unavailable'} ${ocr.detail}`);
  }
  if (!values.uninstall && results.some((result) => ['installed', 'updated', 'linked', 'relinked'].includes(result.status))) {
    print('Restart any running agent session so it picks up the skill.');
  }
}

function commandDoctor(argv) {
  const { values } = parseArgs({ args: argv, options: { build: { type: 'boolean' } } });
  const version = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version;
  let status = ocrStatus();
  let buildError = null;
  if (values.build && status.supported && !status.built) {
    try {
      ensureOcrHelper();
      status = ocrStatus();
    } catch (error) {
      buildError = error;
    }
  }
  print(`shotmark ${version}  (node ${process.version}, ${process.platform}-${process.arch})`);
  print('rendering: ok');
  if (!status.supported) print(`text targets (OCR): unavailable - ${status.reason}. Use pixel coordinates from \`shotmark grid\`.`);
  else if (status.built) print(`text targets (OCR): ok - ${status.binary}`);
  else print('text targets (OCR): helper not built yet - it compiles on first use, or run `shotmark doctor --build`');
  if (buildError) throw buildError;
}

export async function main(argv) {
  const [command, ...rest] = argv;
  // `shotmark locate shot.png | head -3` closes the pipe early; that is not an error.
  process.stdout.on('error', (error) => {
    if (error.code === 'EPIPE') process.exit(0);
    throw error;
  });
  try {
    switch (command) {
      case 'annotate':
        await commandAnnotate(rest);
        break;
      case 'locate':
      case 'ocr':
        await commandLocate(rest);
        break;
      case 'grid':
        await commandGrid(rest);
        break;
      case 'info':
        await commandInfo(rest);
        break;
      case 'spec':
        commandSpec();
        break;
      case 'setup':
        commandSetup(rest);
        break;
      case 'doctor':
        commandDoctor(rest);
        break;
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        print(HELP);
        break;
      case '--version':
      case '-v':
        print(JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version);
        break;
      default:
        throw usageError(`unknown command "${command}"`, 'commands: annotate, locate, grid, info, spec, setup, doctor');
    }
  } catch (error) {
    if (error instanceof ShotmarkError) {
      process.stderr.write(`shotmark: ${error.message}\n`);
      if (error.hint) process.stderr.write(`${error.hint.replace(/^/gm, '  ')}\n`);
      process.exitCode = error.exit;
    } else if (error?.code?.startsWith?.('ERR_PARSE_ARGS')) {
      process.stderr.write(`shotmark: ${error.message}\n  run \`shotmark help\`\n`);
      process.exitCode = EXIT.USAGE;
    } else {
      throw error;
    }
  }
}
