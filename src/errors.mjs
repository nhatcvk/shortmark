export const EXIT = { OK: 0, FAIL: 1, USAGE: 2, TARGET: 3, IO: 4 };

export class ShotmarkError extends Error {
  constructor(message, { exit = EXIT.FAIL, hint } = {}) {
    super(message);
    this.name = 'ShotmarkError';
    this.exit = exit;
    this.hint = hint;
  }
}

/** Bad spec or bad command line: the caller must change what it sent. */
export const usageError = (message, hint) => new ShotmarkError(message, { exit: EXIT.USAGE, hint });

/** A text/ref target could not be resolved to exactly one place. */
export const targetError = (message, hint) => new ShotmarkError(message, { exit: EXIT.TARGET, hint });

export const ioError = (message, hint) => new ShotmarkError(message, { exit: EXIT.IO, hint });

function levenshtein(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length];
}

// Names agents reach for that mean something else here.
const SYNONYMS = {
  label: 'text',
  caption: 'text',
  content: 'text',
  message: 'text',
  stroke: 'color',
  strokeColor: 'color',
  lineWidth: 'strokeWidth',
  thickness: 'strokeWidth',
  size: 'fontSize',
  fontFamily: 'font',
  bg: 'background',
  backgroundColor: 'background',
  position: 'at',
  point: 'at',
  start: 'from',
  end: 'to',
  rect: 'target',
  bbox: 'target',
  bounds: 'target',
  region: 'target',
  selector: 'target',
  number: 'n',
  index: 'n',
  direction: 'side',
  placement: 'side',
  cornerRadius: 'radius',
  borderRadius: 'radius',
  dashed: 'dash',
  alpha: 'opacity',
};

export function suggest(key, allowed) {
  const synonym = SYNONYMS[key];
  if (synonym && allowed.includes(synonym)) return synonym;
  let best = null;
  let bestDistance = 3;
  for (const candidate of allowed) {
    const d = levenshtein(key.toLowerCase(), candidate.toLowerCase());
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best;
}

/** Reject keys we would otherwise silently ignore - a typo must not render as "nothing happened". */
export function checkKeys(object, allowed, where) {
  for (const key of Object.keys(object)) {
    if (allowed.includes(key) || key.startsWith('_') || key.startsWith('$')) continue;
    const guess = suggest(key, allowed);
    throw usageError(
      `${where}: unknown key "${key}"${guess ? ` - did you mean "${guess}"?` : ''}`,
      `allowed keys: ${allowed.join(', ')}`,
    );
  }
}
