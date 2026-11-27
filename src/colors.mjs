import { createCanvas } from '@napi-rs/canvas';
import { usageError } from './errors.mjs';

/** Named colours, tuned like the macOS markup palette. Any other CSS colour passes through. */
export const PALETTE = {
  red: '#ff3b30',
  orange: '#ff9500',
  yellow: '#ffcc00',
  green: '#28cd41',
  teal: '#30b0c7',
  blue: '#007aff',
  purple: '#af52de',
  pink: '#ff2d55',
  black: '#000000',
  white: '#ffffff',
  gray: '#8e8e93',
  grey: '#8e8e93',
};

let probe;

/** @returns {{ css: string, rgba: [number, number, number, number] }} */
export function parseColor(input, where = 'color') {
  if (typeof input !== 'string' || !input.trim()) {
    throw usageError(`${where}: expected a colour string, got ${JSON.stringify(input)}`);
  }
  const raw = input.trim();
  const css = PALETTE[raw.toLowerCase()] ?? raw;
  probe ??= createCanvas(1, 1).getContext('2d');
  // An invalid colour assignment is ignored, so two different sentinels survive it.
  probe.fillStyle = '#010203';
  probe.fillStyle = css;
  const first = probe.fillStyle;
  probe.fillStyle = '#040506';
  probe.fillStyle = css;
  if (first !== probe.fillStyle) {
    throw usageError(
      `${where}: "${input}" is not a colour`,
      `use a name (${Object.keys(PALETTE).join(', ')}) or any CSS colour such as "#ff3b30" or "rgba(255,0,0,0.5)"`,
    );
  }
  probe.clearRect(0, 0, 1, 1);
  probe.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data;
  return { css, rgba: [r, g, b, a / 255] };
}

export function withAlpha(color, alpha) {
  const [r, g, b, a] = parseColor(color).rgba;
  return `rgba(${r}, ${g}, ${b}, ${+(a * alpha).toFixed(3)})`;
}

export function luminance(color) {
  const [r, g, b] = parseColor(color).rgba;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

/** A colour that reads against `color`: white on dark or saturated, near-black on light. */
export const contrastOn = (color) => (luminance(color) > 0.72 ? '#1c1c1e' : '#ffffff');
