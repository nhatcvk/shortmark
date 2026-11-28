<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo-light.svg" alt="shotmark" width="320">
  </picture>
</p>

<p align="center">
  <strong>Screenshot annotation for AI coding agents.</strong><br>
  Boxes, arrows, labels, numbered steps and redaction, drawn from a JSON spec -<br>
  so the agent that writes your user guide can also mark up its screenshots.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2020-339933.svg" alt="Node 20 or newer">
  <img src="https://img.shields.io/badge/agents-Claude%20Code%20%C2%B7%20Codex%20%C2%B7%20Antigravity-f5382c.svg" alt="Works with Claude Code, Codex and Antigravity">
</p>

<p align="center">
  <img src="examples/demo.annotated.png" alt="An admin screen marked up with numbered boxes around a menu item and a button, a callout, a highlight, a redacted email and a curved arrow" width="880">
</p>

Every mark above was drawn by shotmark from [`examples/demo.spec.json`](examples/demo.spec.json) - a file with **no pixel coordinates in it**. Each target is named by the text visible on screen, and the frames fit themselves to the button and menu item around that text.

```json
{ "type": "rect", "id": "add", "target": { "text": "Add holiday", "fit": "control" } },
{ "type": "step", "n": 2, "target": { "ref": "add" } },
{ "type": "callout", "target": { "text": "Filters", "fit": "control" }, "text": "Filter by region or status", "color": "orange" },
{ "type": "redact", "target": "morgan@northwind.example" }
```

<sub>The screen is a mock-up drawn by `examples/make-demo.mjs`, so the picture holds nobody's real data. `npm run demo` regenerates it.</sub>

## Contents

- [Why](#why)
- [Install](#install)
- [Quick start](#quick-start)
- [Saying where things are](#saying-where-things-are)
- [Annotation types](#annotation-types)
- [Command reference](#command-reference)
- [How it works](#how-it-works)
- [Limitations](#limitations)
- [Development](#development)

## Why

A coding agent can take a screenshot. It cannot reliably say *where* on it to draw: the model sees a downscaled copy and estimates coordinates, and a red box that lands 30 px off is worse than no box. So documentation screenshots still end with a human opening an image editor.

shotmark is built around that one problem.

| The agent's problem | What shotmark does |
| --- | --- |
| Guessed coordinates miss | **Name the text instead.** `"target": "Save changes"` is located by OCR. If the text is missing or appears twice, that is an error listing the candidates - never a silent guess. |
| The box should frame the button, not just its label | **`"fit": "control"`** grows the box to the button, field or pill around the text and frames it with an even gap. |
| The thing has no text (icon, chart) | **`shotmark grid`** renders the image with pixel rulers in original coordinates, magnified on request. DOM rects work too, with a `scale` for the device pixel ratio. |
| "Arrow from here to there" is four more numbers to guess | Arrows take targets and stop at the edge of the box. A **`callout`** is box + arrow + label, and finds clear space for its own label. |
| A typo silently draws nothing | Unknown keys are rejected with a *did you mean*. Exit codes separate a bad spec, an unresolved target and an I/O failure. |
| The agent cannot tell whether it worked | stdout is JSON: every mark's resolved box, plus warnings (off-image, loose OCR match, label covering content). |

## Install

```sh
npm install -g github:nhatcvk/shortmark
shotmark setup
```

The first line installs the `shotmark` command. The second registers the skill with every agent it finds on the machine (Claude Code, Codex, Antigravity) and builds the OCR helper. Restart the agent session and it knows how to annotate images.

- **Requirements**: Node 20 or newer. Text targets also need macOS with the Xcode command line tools (`xcode-select --install`); everything else runs wherever Node and `@napi-rs/canvas` do.
- **No install scripts**: the package and its single dependency run nothing at install time, so `npm install -g --ignore-scripts github:nhatcvk/shortmark` works identically.
- **Update**: run the same two commands again.
- **Uninstall**: `shotmark setup --uninstall && npm uninstall -g shotmark`. `setup` only ever replaces or removes files it created.
- **Other agents**: `shotmark setup --dir <skills-directory>` installs the skill anywhere. For an agent without skills, add one line to its instructions file (`AGENTS.md`, `GEMINI.md`, ...):

  ```
  To annotate a screenshot (boxes, arrows, labels, redaction) use the `shotmark` CLI; run `shotmark spec` first for the format.
  ```

## Quick start

Ask your agent for what you want, in words:

> Take a screenshot of the settings page and mark the Save button with a red box and an arrow saying "Click to save".

or run it yourself:

```sh
# 1. Find the target (optional - annotate does this too)
shotmark locate shot.png "Save changes"
# "Save changes": 1 match
#   nth 1: [600, 500, 120, 20]

# 2. Annotate. The input is never modified.
shotmark annotate shot.png -o docs/save.png --spec '{"annotations":[
  {"type": "callout", "target": {"text": "Save changes", "fit": "control"}, "text": "Click to save"}
]}'

# 3. Look at docs/save.png. Adjust the spec and re-run; it takes well under a second.
```

A spec is a JSON object, passed as a file, on stdin (`--spec -`) or inline:

```jsonc
{
  "scale": 2,                                          // multiply every pixel number (the DPR, for DOM rects)
  "style": { "color": "red", "strokeWidth": 3, "fontSize": 24 },
  "crop": { "around": "annotations", "padding": 60 },  // keep only the marked area
  "annotations": [ /* ... */ ]
}
```

The complete reference is [`skill/SKILL.md`](skill/SKILL.md) - the same text agents load as their skill and that `shotmark spec` prints.

## Saying where things are

A target can be given four ways. Prefer the one highest in this list that applies.

```jsonc
"Save changes"                                  // 1. text on the image
{ "text": "Save changes", "fit": "control" }    // 2. the button, field or pill that text sits in
{ "text": "Team plan", "fit": "container" }     //    ...or the card, panel or dialog around it
[412, 96, 180, 36]                              // 3. a box: x, y, w, h in image pixels
{ "ref": "menu" }                               // 4. another annotation, by its "id"
```

**Text** is matched case-insensitively, across a wrapped line, and tolerantly: a missing accent or an `I` read as `l` still matches, with a warning. A whole-line match beats a partial one, so `"All Customers"` does not collide with `"All Customers - Read Only"`. When text repeats, pick with `"nth"`, `"near": [x, y]` or `"within": [x, y, w, h]`; several texts can share one box with `"text": ["First name", "Last name"]`.

**DOM rectangles** from Playwright or DevTools drop straight in. Set `"scale"` to the device pixel ratio and use `getBoundingClientRect()` values as they are.

**No text and no DOM?** `shotmark grid` draws rulers in original image pixels, so coordinates are read rather than estimated:

<p align="center">
  <img src="examples/demo.grid.png" alt="A button magnified six times with labelled pixel rulers on all four sides" width="640">
</p>

Arrow ends and text positions take the same targets, optionally with an anchor: `{"text": "Total", "anchor": "right", "offset": [12, 0]}`. An arrow aimed at a target without an anchor stops at the edge of its box.

## Annotation types

<table>
  <tr><th>Type</th><th width="288">Example</th><th>Draws</th><th>Useful options</th></tr>
  <tr><td><code>rect</code></td><td align="center"><img src="examples/types/rect.png" alt="A box around the Pay now button" width="260"></td><td>A rectangular frame around a target</td><td><code>padding</code> <code>strokeWidth</code> <code>radius</code> <code>fill</code> <code>dash</code></td></tr>
  <tr><td><code>ellipse</code></td><td align="center"><img src="examples/types/ellipse.png" alt="An ellipse around the total due line" width="260"></td><td>An oval frame around a target</td><td><code>padding</code> <code>strokeWidth</code> <code>fill</code> <code>dash</code></td></tr>
  <tr><td><code>arrow</code></td><td align="center"><img src="examples/types/arrow.png" alt="An arrow pointing at the Pay now button" width="260"></td><td>An arrow from one point or target to another</td><td><code>head</code> <code>curve</code> <code>dash</code> <code>gap</code></td></tr>
  <tr><td><code>line</code></td><td align="center"><img src="examples/types/line.png" alt="A line under the invoice number" width="260"></td><td>A plain line between two points or targets</td><td><code>strokeWidth</code> <code>dash</code> <code>gap</code></td></tr>
  <tr><td><code>text</code></td><td align="center"><img src="examples/types/text.png" alt="The words Due Friday written on the card" width="260"></td><td>A label at a point</td><td><code>anchor</code> <code>fontSize</code> <code>maxWidth</code> <code>background</code> <code>align</code></td></tr>
  <tr><td><code>callout</code></td><td align="center"><img src="examples/types/callout.png" alt="A boxed Pay now button with an arrow from the label Click here" width="260"></td><td>Frame + arrow + label, auto-placed</td><td><code>side</code> <code>distance</code> <code>labelAt</code> <code>shape</code></td></tr>
  <tr><td><code>step</code></td><td align="center"><img src="examples/types/step.png" alt="Numbered badges 1 and 2 beside the total and the button" width="260"></td><td>A numbered badge</td><td><code>n</code> <code>anchor</code> <code>size</code></td></tr>
  <tr><td><code>highlight</code></td><td align="center"><img src="examples/types/highlight.png" alt="The total due line tinted yellow" width="260"></td><td>Marker-pen tint</td><td><code>color</code> <code>opacity</code></td></tr>
  <tr><td><code>spotlight</code></td><td align="center"><img src="examples/types/spotlight.png" alt="The card dimmed except for the Pay now button" width="260"></td><td>Dims everything except the target</td><td><code>opacity</code> <code>padding</code></td></tr>
  <tr><td><code>redact</code></td><td align="center"><img src="examples/types/redact.png" alt="The email covered by a solid black block" width="260"></td><td>A solid block, for anything sensitive</td><td><code>color</code></td></tr>
  <tr><td><code>blur</code></td><td align="center"><img src="examples/types/blur.png" alt="The email blurred" width="260"></td><td>Cosmetic obscuring, soft</td><td><code>strength</code></td></tr>
  <tr><td><code>pixelate</code></td><td align="center"><img src="examples/types/pixelate.png" alt="The email turned into coarse blocks" width="260"></td><td>Cosmetic obscuring, blocky</td><td><code>size</code></td></tr>
</table>

Colours are named (`red` `orange` `yellow` `green` `teal` `blue` `purple` `pink` `black` `white` `gray`) or any CSS colour. Stroke width and type size scale with the image by default, so a retina capture is not annotated in hairlines. Labels render in any script the system has fonts for.

## Command reference

```
shotmark annotate <image> --spec <file | - | '{json}'> [-o <out>] [--overwrite]
shotmark locate   <image> [text ...] [--lang vi-VN,en-US] [--exact] [--json]
shotmark grid     <image> [-o <out>] [--step <px>] [--region x,y,w,h]
shotmark info     <image>
shotmark spec
shotmark setup    [--link] [--dir <skills-dir>] [--uninstall]
shotmark doctor   [--build]
```

| Command | Purpose |
| --- | --- |
| `annotate` | Draw a spec onto an image. Writes `<name>.annotated.png` beside the input unless `-o` is given; `.png`, `.jpg` and `.webp` are supported. |
| `locate` | Show where text is on the image. With no text, list everything OCR can read. |
| `grid` | The image with pixel rulers; `--region` magnifies an area. |
| `info` | Width and height. |
| `spec` | Print the full spec reference. |
| `setup` | Install or remove the agent skill; build the OCR helper. |
| `doctor` | Report whether rendering and OCR are working. |

| Exit code | Meaning |
| --- | --- |
| `0` | Done. Read `warnings` in the output all the same. |
| `2` | The spec or the arguments are wrong. The message names the key and suggests a fix. |
| `3` | A text target was not found, or matched several places. Every candidate is listed. |
| `4` | A file could not be read or written. |

## How it works

- **Rendering** uses [`@napi-rs/canvas`](https://github.com/Brooooooklyn/canvas) (Skia): one dependency, a prebuilt binary, no install scripts, and system fonts with fallback.
- **OCR** is [`native/ocr-vision.swift`](native/ocr-vision.swift), a small program over Apple's Vision framework. It reads the whole image, then re-reads it in overlapping tiles sized to the text, because Vision skips small text on a large screenshot. It is compiled on first use; a new image takes about a second and its results are cached, so repeated runs are instant.
- **Fitting** reads the pixels. OCR boxes are tightened to the ink so padding is even on every side; `"fit": "control"` and `"fit": "container"` grow outwards from the text across the face it sits on (flat or gradient) until they reach a real edge.
- **Sizing** follows the screenshot: stroke, type and badges scale with the image width and with the height of the text OCR found, so a 3x phone capture is not marked up in hairlines.
- **Placement** scores candidate spots for every label and step badge: what is underneath (text found by OCR, edge density, pale borders), whether the arrow would cross text or a control, overlap with other marks, and distance. A label may wrap, shrink slightly, or sit against its frame as a caption to stay off the content.
- **Layering** is fixed: pixel edits, then highlights, spotlight, shapes, and labels on top. The order of the spec cannot smear a stroke or bury a label.

## Limitations

- **Text targets are macOS-only.** Elsewhere use coordinates; the rest does not depend on the platform, though it has only been run on macOS so far.
- **OCR reads text, not icons.** It can also confuse look-alike glyphs (`I` and `l`); those still match, with a warning.
- **`"fit"` needs a face to follow.** Photos and icon-only buttons need coordinates. On plain page text there is nothing to fit, and you get a warning plus the text box.
- **A dense screen may have no free spot for a label or badge.** It is drawn anyway (a label gets a solid background) and you get a warning; move it with `side`, `labelAt` or `anchor`, or split the image in two.
- **`blur` and `pixelate` are cosmetic.** Use `redact` for anything that must not be recoverable.
- **It does not take screenshots.** Use Playwright, a browser tool or `screencapture`; shotmark starts from the image.

## Development

```sh
git clone https://github.com/nhatcvk/shortmark.git
cd shortmark
scripts/install.sh     # links the command and the skill to this checkout
npm test               # runs with a fake OCR result, so it does not need macOS
npm run demo           # regenerates the images in examples/
npm run eval           # 45 annotation requests on 11 rendered pages, checked against where the elements really are
```

`scripts/install.sh` installs the dependency with lifecycle scripts off, then symlinks instead of copying, so edits take effect immediately; `scripts/install.sh --uninstall` undoes it.

| Path | Contents |
| --- | --- |
| `src/scene.mjs` | Spec validation, target resolution, layout and drawing |
| `src/ocr.mjs` | The Vision helper, its cache, and text matching |
| `src/grid.mjs` | The ruler overlay |
| `src/setup.mjs` | Skill installation |
| `skill/SKILL.md` | The spec reference, shipped as the agent skill |
| `eval/` | Test pages, cases with ground truth, and the brief for a reviewing agent ([how it works](eval/README.md)) |

Issues and pull requests are welcome. A failing spec plus the image it ran on is the most useful bug report.

## Related work

[ainotate](https://pypi.org/project/ainotate/) (Python, AGPL) also captures pages and assembles whole guides; [image-annotator-mcp](https://github.com/vapvarun/image-annotator-mcp) is an MCP server that draws from pixel coordinates. shotmark is deliberately narrower: annotate an existing image, accurately, from any agent that has a shell.

## License

[MIT](LICENSE)
