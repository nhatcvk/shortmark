const DEFAULT_FAMILIES = '"Helvetica Neue", "Segoe UI", "Noto Sans", "DejaVu Sans", Arial, sans-serif';

export function fontString({ fontSize, bold = true, italic = false, font }) {
  const family = font
    ? `${font.includes(',') ? font : `"${font.replace(/"/g, '')}"`}, ${DEFAULT_FAMILIES}`
    : DEFAULT_FAMILIES;
  return `${italic ? 'italic ' : ''}${bold ? 'bold' : 'normal'} ${fontSize}px ${family}`;
}

function wrapParagraph(ctx, paragraph, maxWidth) {
  if (!maxWidth || ctx.measureText(paragraph).width <= maxWidth) return [paragraph];
  const lines = [];
  let current = '';
  const push = (piece) => {
    const candidate = current ? current + piece : piece.trimStart();
    if (!current || ctx.measureText(candidate.trimEnd()).width <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current.trimEnd());
      current = piece.trimStart();
    }
  };
  for (const word of paragraph.split(/(\s+)/).filter(Boolean)) {
    if (/\s/.test(word) || ctx.measureText(word).width <= maxWidth) {
      push(word);
    } else {
      // A single unbreakable run (CJK, URL): break it by character.
      for (const ch of word) push(ch);
    }
  }
  if (current.trim()) lines.push(current.trimEnd());
  return lines;
}

/** Measure a block of text. Width and height describe the glyph block, without background padding. */
export function layoutText(ctx, text, style) {
  const font = fontString(style);
  ctx.save();
  ctx.font = font;
  const lines = String(text)
    .split('\n')
    .flatMap((paragraph) => wrapParagraph(ctx, paragraph, style.maxWidth))
    .map((line) => ({ text: line, width: ctx.measureText(line).width }));
  const metrics = ctx.measureText('Hg');
  ctx.restore();

  const ascent = metrics.fontBoundingBoxAscent || style.fontSize * 0.92;
  const descent = metrics.fontBoundingBoxDescent || style.fontSize * 0.24;
  const lineHeight = Math.round(style.fontSize * 1.28);
  return {
    font,
    lines,
    ascent,
    descent,
    lineHeight,
    fontSize: style.fontSize,
    width: Math.ceil(Math.max(1, ...lines.map((line) => line.width))),
    height: lineHeight * lines.length,
  };
}

/**
 * Draw a measured block with its top-left glyph corner at (x, y).
 * `halo` is an outline colour drawn under the glyphs so text survives any background.
 */
export function drawTextBlock(ctx, layout, x, y, { color, align = 'left', halo = null, haloWidth = 0 }) {
  ctx.save();
  ctx.font = layout.font;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.lineJoin = 'round';
  ctx.setLineDash([]);

  const place = (line, index) => {
    const slack = layout.width - line.width;
    const lx = x + (align === 'center' ? slack / 2 : align === 'right' ? slack : 0);
    const ly = y + index * layout.lineHeight + (layout.lineHeight - (layout.ascent + layout.descent)) / 2 + layout.ascent;
    return [lx, ly];
  };

  if (halo && haloWidth > 0) {
    ctx.strokeStyle = halo;
    ctx.lineWidth = haloWidth * 2;
    layout.lines.forEach((line, index) => ctx.strokeText(line.text, ...place(line, index)));
    // The halo already carries any drop shadow; a second one under the fill would double it.
    ctx.shadowColor = 'transparent';
  }
  ctx.fillStyle = color;
  layout.lines.forEach((line, index) => ctx.fillText(line.text, ...place(line, index)));
  ctx.restore();
}
