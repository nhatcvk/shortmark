---
name: shotmark
description: Annotate a screenshot or any image with red boxes, arrows, text labels, callouts, numbered steps, highlights, blur/redaction or a crop, using the `shotmark` CLI. Use when writing a user guide, tutorial, README, bug report or release note that needs a marked-up screenshot, or when asked to circle, box, point at, label, highlight or redact something on an image.
---

# shotmark - mark up screenshots from a JSON spec

`shotmark` draws annotations on an existing image. You describe **what to mark**; it works out pixels, draws, and writes a new file. It never captures screenshots - take those with whatever you already use (Playwright, a browser tool, `screencapture`).

```
shotmark annotate <image> --spec <file | - | '{json}'> [-o <out.png|.jpg|.webp>]
shotmark locate   <image> [text ...]        # where is this text? (no text: list all text on the image)
shotmark grid     <image> [-o <out>] [--region x,y,w,h]   # same image with pixel rulers, to read coordinates off
shotmark info     <image>                   # width / height
```

If `shotmark` is not on PATH, ask the user to install it: `npm install -g github:nhatcvk/shortmark && shotmark setup`.

## The loop

1. **Find the target.** Prefer naming visible text over guessing pixels:
   `shotmark locate shot.png "Save changes"` prints its box, or tells you it is ambiguous / lists similar text.
2. **Annotate.** Output defaults to `<name>.annotated.png` beside the input; the input is never modified.
   ```
   shotmark annotate shot.png -o docs/img/save.png --spec '{"annotations":[
     {"type":"callout","target":"Save changes","text":"Click to save"}
   ]}'
   ```
3. **Look at the result.** Open the output image and check every mark lands where intended - exit 0 with no warnings means the spec was valid, not that the marks are right. The JSON on stdout lists each mark's resolved box and any `warnings`. For a tight fit, `shotmark grid <output> --region ...` magnifies it. Fix and re-run; it is cheap.

Start from a clean screenshot: marks already drawn on an image are read as content (OCR will find their text).

## Saying where things are

Every number is in pixels of the **original image**, origin top-left. Three ways to get them right, best first:

| Source | How |
| --- | --- |
| **Visible text** (macOS: Apple Vision OCR) | `"target": "Save changes"` - no coordinates at all |
| **DOM rect** from Playwright / DevTools `getBoundingClientRect()` | `"target": [x, y, w, h]` and set top-level `"scale"` to the device pixel ratio (2 on retina) so CSS px become image px |
| **Reading the image** | Run `shotmark grid shot.png -o grid.png`, open the grid image, read numbers off the rulers. Add `--region x,y,w,h` to magnify (accurate to 1-2 px). Without `-o` the grid goes to the system temp dir; the path is printed. Do not estimate from the plain screenshot: what you see may be downscaled. |

A coordinate may also be a percentage string: `"50%"` is half the image width (for x / w) or height (for y / h).

### Targets (a box)

Used by `target` on every shape, and by arrow ends.

```jsonc
[120, 80, 200, 40]                         // x, y, w, h
"Save changes"                             // text on the image (case-insensitive)
{"text": "Edit", "nth": 3}                 // 3rd match in reading order (1-based)
{"text": "Edit", "near": [1180, 600]}      // the match closest to a point
{"text": "Edit", "within": [900, 400, 400, 300]}   // only matches inside a region
{"text": "Customers", "match": "exact"}    // whole line must equal it (default: "contains")
{"text": ["First name", "Last name"]}      // one box around several texts
{"text": "Add user", "fit": "control"}     // the whole button / field / pill the text sits in
{"text": "Team plan", "fit": "container"}  // the whole card / panel / dialog the text sits in
{"ref": "menu"}                            // the box of the annotation with "id": "menu"
{"union": [[10, 10, 50, 20], "Total"]}     // one box around any mix of the above
```

Text that appears more than once is an **error (exit 3)**, never a guess - the message lists every match with its `nth`. A whole-line match beats a partial one, so `"All Customers"` does not collide with `"All Customers - Read Only"`. All unresolved targets in a spec are reported together.

Write the text the way it reads on screen. A phrase may run over a line break (a wrapped button label, a sentence in a paragraph) and still be one target. Missing accents (`"Thanh toan"` for `Thanh toán`), full-width characters and `I`/`l`, `O`/`0` mix-ups still match, with a "matched loosely" warning.

**A text target is the box of the glyphs, not of the control.** `"target": "Add user"` frames the words (tightened to the actual ink, so the gap is the same on all four sides), not the whole button.

**To frame the control, add `"fit": "control"`**: `{"text": "Add user", "fit": "control"}` grows the box to the flat-coloured shape around the text - a button, a selected menu pill, the inside of an input (name the value shown in it), a badge - and frames it with a thin even gap. Flat and gradient faces both work. It also works on a rough literal box: `{"box": [x, y, w, h], "fit": "control"}` snaps a box drawn around the label to the control. If the text sits directly on the page background there is nothing to fit: you get a warning and the plain text box. Controls with a photo or an icon-only face need bounds from `shotmark grid` or a DOM rect.

**To frame the card, panel or dialog around some text, use `"fit": "container"`**: name any text inside it (its title is the usual choice) - `{"text": "Delete project?", "fit": "container"}` for a dialog, `{"text": "Revenue", "fit": "container"}` for a dashboard card. Use it whenever the request says "the whole card / section / dialog"; `spotlight` on a container target dims everything around that card.

Padding: a text target gets room by default (about 0.45x the text height on every side, less where the next word on the row is closer than that; less for highlight/redact/blur); a fitted control gets a 3 px gap; a literal box is used exactly. Override with `"padding": 8` or `"padding": [12, 6]` (x, y). A shape's stroke is drawn **outside** its box, so a box on an element's exact bounds frames it without covering its edge; add `"padding": 3` for a visible gap.

`"box": [x, y, w, h]` and loose `"x" "y" "w" "h"` keys are accepted as synonyms for a literal `target`.

### Points (arrow ends, text position)

```jsonc
[640, 300]                                          // x, y
{"text": "Total", "anchor": "right", "offset": [12, 0]}   // a point on a target's box
{"ref": "menu", "anchor": "bottom"}
```

Anchors: `top-left` `top` `top-right` `left` `center` `right` `bottom-left` `bottom` `bottom-right`.
An arrow end given a target **without** an anchor stops at the edge of that box, aimed at its centre - usually what you want. `gap` is the clearance left between the tip and that box (default: stroke width + 3).

## Spec

```jsonc
{
  "scale": 2,                       // optional: multiply every pixel number (use the DPR for DOM rects)
  "style": {"color": "red", "strokeWidth": 3, "fontSize": 24, "font": "Helvetica Neue", "halo": true, "shadow": false},
  "crop": {"around": "annotations", "padding": 60},   // optional, see below
  "ocr": {"lang": ["vi-VN", "en-US"]},                // optional; language is auto-detected - set it only if text is misread
  "annotations": [ ... ]
}
```

A bare array is accepted as shorthand for `{"annotations": [...]}`. Unknown keys are rejected with a suggestion.

Defaults scale with the image **and with the size of the text in it** (figures are for a 1x desktop screenshot up to 1400 px wide; a retina capture gets double, a phone screenshot about triple): stroke 3, font 20, rect corner radius about 4 (`"radius": 0` for square), step badge 30. Leave sizes out unless asked. `style.color` (default red) sets the colour of every mark **except** `highlight` (yellow) and `redact` (black), which keep their own defaults unless given a `color`.

Common keys on every annotation: `type`, `id` (so others can `ref` it), `color`, `opacity` (0-1), `note` (ignored, for your own comments).

| type | required | optional |
| --- | --- | --- |
| `rect` | `target` | `padding` `strokeWidth` `radius` `fill` (`true` = tinted) `dash` |
| `ellipse` | `target` | `padding` `strokeWidth` `fill` `dash` - wraps a text/ref target; a literal box is the ellipse's bounding box |
| `arrow` | `from` `to` | `strokeWidth` `head` (`end` `start` `both` `none`) `curve` (-1..1; left out, the arrow is straight unless that strikes through words, then it bends gently round them; `0` forces straight) `dash` `gap` |
| `line` | `from` `to` | `strokeWidth` `dash` `gap` |
| `text` | `text` `at` | `anchor` (which corner of the text sits at `at`; default `top-left`) `fontSize` `bold` (default true) `italic` `font` `align` `maxWidth` (wraps) `background` (`true` or a colour) `textColor` `halo` |
| `callout` | `target` `text` | box + arrow + label in one. `side` (`auto`, or `right` `left` `top` `bottom` `top-right` ...) `distance` (target to label, default about 2.6x font size) `labelAt` ([x, y] of the label's top-left) `shape` (`rect` `ellipse` `none`) plus every `rect`, `arrow` and `text` styling key |
| `step` | `n` and (`at` or `target`) | numbered badge. `at` is the badge **centre**. On a `target` the badge finds its own place: a corner of the frame when nothing is under it (top-left first), otherwise beside, above or below the target - wherever it hides no text, no other mark and none of the target's own content, and is not nearer to a neighbour's words than to its own target. Leave it to that; `anchor` (a corner or edge name) pins it. `size` is the diameter. Badges are nudged to stay fully inside the image. `textColor` |
| `highlight` | `target` | marker-pen tint, default yellow. `padding` `radius` |
| `spotlight` | `target` | dims everything except the target(s). `opacity` `padding` `radius` |
| `redact` | `target` | solid block, default black. **Use this for secrets.** |
| `blur` / `pixelate` | `target` | `strength` / `size`. Cosmetic only - blurred text can be recovered; use `redact` for anything sensitive. |

Colours: `red orange yellow green teal blue purple pink black white gray`, or any CSS colour (`#ff3b30`, `rgba(0,0,0,.5)`).

`\n` in `text` starts a new line. Text is bold with a thin contrasting outline (`halo`) so it stays readable on any background; `"background": true` puts it on a filled pill instead.

**Callout `side: "auto"`** tries eight directions at several distances and takes the spot that stays inside the image, sits on blank pixels (not over text, detail or a pale control), keeps its arrow from crossing text and borders, avoids other marks and earlier labels, and is closest - preferring right, then below. To find room it may wrap the label onto two or three lines, set it a little smaller, or - when the only clear space is right against the frame - place it there as a caption with no arrow. A fixed `side` still chooses its own distance. If every spot covers something the label gets a solid background and you get a warning; then set `side`, `labelAt` or a smaller `fontSize`, or mark less on one image.

**Layering** is fixed, not spec order: redact/blur/pixelate, then highlight, spotlight, shapes and arrows, then text and step badges on top.

**Crop**: `"crop": {"around": "annotations", "padding": 60}` keeps just the marked area; `"crop": {"target": "Billing", "padding": 40}` or `"crop": [x, y, w, h]` picks a region. Annotation coordinates stay in original-image pixels either way. The edges of an `around` / `target` crop shift a few pixels so they do not cut through a line of text; a literal `[x, y, w, h]` is used exactly.

## Recipes

Box three menu items, point at them, label it (the classic user-guide shot):

```json
{"annotations": [
  {"type": "callout",
   "target": {"text": ["Export orders", "Import orders"]},
   "text": "New bulk actions", "side": "right"}
]}
```

Numbered steps in one colour (set it once in `style`). The first frames a whole button, the second a line of text, the third a control with no text (bounds from `shotmark grid`):

```json
{"style": {"color": "blue"},
 "annotations": [
  {"type": "rect", "id": "a", "target": {"text": "Add user", "fit": "control"}},
  {"type": "step", "n": 1, "target": {"ref": "a"}},
  {"type": "rect", "id": "b", "target": {"text": "Customers", "nth": 2}},
  {"type": "step", "n": 2, "target": {"ref": "b"}},
  {"type": "rect", "id": "c", "target": [946, 24, 36, 34], "padding": 3},
  {"type": "step", "n": 3, "target": {"ref": "c"}}
]}
```

Arrow from your own label to a thing, placed by hand:

```json
{"annotations": [
  {"type": "text", "id": "t", "text": "Totals update live", "at": [480, 610]},
  {"type": "arrow", "from": {"ref": "t"}, "to": "Grand total"}
]}
```

DOM rects from a retina Playwright screenshot, cropped to the interesting part:

```json
{"scale": 2, "crop": {"around": "annotations"},
 "annotations": [{"type": "callout", "target": [412, 96, 180, 36], "text": "Export"}]}
```

Hide an email before sharing: `{"type": "redact", "target": "jane@example.com"}`

## When it goes wrong

- **exit 2** - the spec or arguments are wrong; the message names the key and suggests the fix.
- **exit 3** - a text target was not found (closest texts are listed) or matched several places (each listed with its `nth`). Pick one, or switch to coordinates. If the closest text is a garbled version of what you wanted (`"ohn_smithy"` for `john_smith`), OCR misread it: use that text's listed box as a literal target, or coordinates from the grid. (`shotmark locate` itself exits 3 only for not-found; several matches are listed with exit 0.)
- **exit 4** - a file could not be read or written.
- A `warnings` entry saying a text was "matched loosely" means OCR read it slightly differently (`I`/`l`, `O`/`0`, an accent): look at the output.
- Other warnings name the mark and the fix: a label or badge that had to cover something (too crowded - move it, or split the image in two), an arrow too short to read (move its start further away), `"fit"` that found no control (the plain text box was used).
- The first text target on a new image takes about a second (OCR); results are cached, so re-runs are instant.
- "The whole line / row / card" is not the words you name: a text target is exactly those words. Name the full text of the line, give several texts in one `"text": [...]`, or use `"fit"`.
- OCR sees text only. For an icon, a chart or an empty field, use coordinates from `shotmark grid` or a DOM rect. Outside macOS there is no OCR; coordinates still work everywhere.
- Keep it readable: at most about five marks per image, one colour unless colours carry meaning. Two screenshots beat one crowded one.
