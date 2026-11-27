import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { usageError } from './errors.mjs';
import { ensureOcrHelper, ocrStatus } from './ocr.mjs';

const SKILL_SOURCE = fileURLToPath(new URL('../skill', import.meta.url));
const SKILL_NAME = 'shotmark';

/** Where each agent looks for user-level skills, and the directory whose presence means it is installed. */
function knownAgents(home) {
  const agents = [
    { agent: 'Claude Code', present: path.join(home, '.claude'), skills: path.join(home, '.claude', 'skills') },
    { agent: 'Codex', present: path.join(home, '.codex'), skills: path.join(home, '.agents', 'skills') },
    { agent: 'Antigravity', present: path.join(home, '.gemini'), skills: path.join(home, '.gemini', 'config', 'skills') },
  ];
  // Claude Code honours CLAUDE_CONFIG_DIR for a second profile.
  const custom = process.env.CLAUDE_CONFIG_DIR;
  if (custom && path.resolve(custom) !== path.join(home, '.claude')) {
    agents.push({ agent: 'Claude Code (CLAUDE_CONFIG_DIR)', present: custom, skills: path.join(custom, 'skills') });
  }
  return agents;
}

const realpath = (target) => {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
};

/** Only ever replace or remove something this tool put there. */
function describe(dest) {
  let stat;
  try {
    stat = fs.lstatSync(dest);
  } catch {
    return { kind: 'absent' };
  }
  if (stat.isSymbolicLink()) {
    return realpath(dest) === realpath(SKILL_SOURCE) ? { kind: 'our-link' } : { kind: 'foreign', detail: `a link to ${fs.readlinkSync(dest)}` };
  }
  if (stat.isDirectory()) {
    const entries = fs.readdirSync(dest);
    const skill = path.join(dest, 'SKILL.md');
    const ours =
      entries.every((entry) => entry === 'SKILL.md') &&
      fs.existsSync(skill) &&
      /^name:\s*shotmark\s*$/m.test(fs.readFileSync(skill, 'utf8').slice(0, 400));
    return ours ? { kind: 'our-copy' } : { kind: 'foreign', detail: 'a directory this tool did not create' };
  }
  return { kind: 'foreign', detail: 'a file' };
}

function installInto(skillsDir, link) {
  const dest = path.join(skillsDir, SKILL_NAME);
  const state = describe(dest);
  if (state.kind === 'foreign') return { dest, status: 'skipped', detail: `${state.detail}; remove it first` };
  if (state.kind === 'our-link' && link) return { dest, status: 'ok', detail: 'already linked' };
  // Two agents can share one skills folder through a link; writing through it twice is a no-op.
  if (state.kind !== 'absent') fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  if (link) {
    fs.symlinkSync(SKILL_SOURCE, dest, 'dir');
    return { dest, status: state.kind === 'absent' ? 'linked' : 'relinked' };
  }
  fs.mkdirSync(dest);
  fs.copyFileSync(path.join(SKILL_SOURCE, 'SKILL.md'), path.join(dest, 'SKILL.md'));
  return { dest, status: state.kind === 'absent' ? 'installed' : 'updated' };
}

function removeFrom(skillsDir) {
  const dest = path.join(skillsDir, SKILL_NAME);
  const state = describe(dest);
  if (state.kind === 'absent') return null;
  if (state.kind === 'foreign') return { dest, status: 'skipped', detail: state.detail };
  fs.rmSync(dest, { recursive: true, force: true });
  return { dest, status: 'removed' };
}

/**
 * Register the skill with the coding agents on this machine and build the OCR helper.
 * @param {{ link?: boolean, uninstall?: boolean, dirs?: string[], home?: string }} options
 */
export function setup({ link = false, uninstall = false, dirs = [], home = os.homedir() } = {}) {
  const targets = knownAgents(home)
    .filter((entry) => fs.existsSync(entry.present))
    .map(({ agent, skills }) => ({ agent, skills }));
  for (const dir of dirs) {
    if (!dir) throw usageError('--dir needs a skills directory, e.g. --dir ~/.claude/skills');
    targets.push({ agent: 'custom', skills: path.resolve(dir.replace(/^~(?=$|\/)/, home)) });
  }

  // The same folder reached twice (shared via a link, or passed with --dir) is handled once.
  const seen = new Set();
  const results = [];
  for (const target of targets) {
    const key = realpath(target.skills) ?? target.skills;
    if (seen.has(key)) continue;
    seen.add(key);
    const outcome = uninstall ? removeFrom(target.skills) : installInto(target.skills, link);
    if (outcome) results.push({ agent: target.agent, ...outcome });
  }

  let ocr = null;
  if (!uninstall) {
    const status = ocrStatus();
    if (!status.supported) ocr = { ok: false, detail: `${status.reason} - use coordinates from \`shotmark grid\`` };
    else {
      try {
        ocr = { ok: true, detail: ensureOcrHelper() };
      } catch (error) {
        ocr = { ok: false, detail: `${error.message}${error.hint ? ` (${error.hint})` : ''}` };
      }
    }
  }
  return { results, ocr, agentsFound: targets.length };
}
