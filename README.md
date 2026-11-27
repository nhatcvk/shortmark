# shotmark

Mark up screenshots from a JSON spec - boxes, arrows, text, callouts, numbered steps, highlights, redaction, crop - so a coding agent (Claude Code, Codex, Antigravity) can produce the annotated images a user guide needs without a human opening Preview.

![An admin screen annotated with numbered boxes, a callout, a highlight, a redaction and a curved arrow](examples/demo.annotated.png)

Every mark above came from [`examples/demo.spec.json`](examples/demo.spec.json). None of it uses pixel coordinates the agent had to guess: targets are named by their visible text.

```sh
shotmark annotate shot.png -o docs/save.png --spec '{"annotations":[
  {"type": "callout", "target": "Save changes", "text": "Click to save"}
]}'
```

## Why this exists

An agent can take a screenshot, but it is bad at saying *where* on it to draw. Models see a downscaled copy and estimate coordinates; a red box that is 30 px off is worse than none. shotmark is built around that problem:

| Problem | What shotmark does |
| --- | --- |
| Guessed coordinates miss | **Text targets**: `"target": "Save changes"` is located with Apple Vision OCR. Ambiguous or missing text is an error that lists the candidates, never a silent guess. |
| The thing has no text (icon, chart) | `shotmark grid` renders the image with pixel rulers in *original* coordinates, with `--region` to magnify. DOM rects work too: pass `"scale": <devicePixelRatio>`. |
| "Arrow from here to there" needs four more guessed numbers | Arrows take targets and stop at the edge of the box. A `callout` is box + arrow + label, and places its own label in clear space. |
| A typo in the spec silently draws nothing | Unknown keys are rejected with a "did you mean". Exit codes separate bad spec (2), unresolved target (3), I/O (4). |
| The agent cannot tell if it worked | stdout is JSON with every mark's resolved box plus warnings (off-image, loose OCR match, label over content). |

## Install

```sh
git clone https://github.com/nhatcvk/shortmark.git
cd shortmark
scripts/install.sh
```

Needs Node 20+. Text targets additionally need macOS with the Xcode command line tools (for the Vision OCR helper, compiled once).

`scripts/install.sh` installs the single dependency with lifecycle scripts disabled, builds the OCR helper, links the `shotmark` command into `~/.local/bin`, and links the skill into whichever of `~/.claude/skills`, `~/.claudesw/skills`, `~/.agents/skills` (Codex) and `~/.gemini/config/skills` (Antigravity) exist. Everything is a symlink to this checkout; `scripts/install.sh --uninstall` removes exactly those links.

For an agent without skill support, add one line to its instructions file (`AGENTS.md`, `GEMINI.md`, ...):

```
To annotate a screenshot (boxes, arrows, labels, redaction) use the `shotmark` CLI; run `shotmark spec` first for the format.
```

## Use

```
shotmark annotate <image> --spec <file | - | '{json}'> [-o <out>] [--overwrite]
shotmark locate   <image> [text ...] [--lang vi-VN,en-US] [--json] [--exact]
shotmark grid     <image> [-o <out>] [--step <px>] [--region x,y,w,h]
shotmark info     <image>
shotmark spec          # the full spec reference (same text as the skill)
shotmark doctor        # is rendering / OCR working?
```

The spec reference lives in one place, [`skill/SKILL.md`](skill/SKILL.md) - it is what agents load as a skill and what `shotmark spec` prints.

Annotation types: `rect`, `ellipse`, `arrow`, `line`, `text`, `callout`, `step`, `highlight`, `spotlight`, `redact`, `blur`, `pixelate`. Colours are named (`red`, `blue`, ...) or any CSS colour. Stroke width and font size scale with the image by default, so retina captures are not annotated in hairlines.

## How it is built

- **Rendering**: [`@napi-rs/canvas`](https://github.com/Brooooooklyn/canvas) (Skia). One dependency, prebuilt binary, no install scripts; system fonts with fallback, so Vietnamese and CJK labels work.
- **OCR**: [`native/ocr-vision.swift`](native/ocr-vision.swift), ~150 lines over Apple's Vision framework, compiled on first use into `.cache/`. Results are cached per image.
- **Layout**: `src/scene.mjs` resolves targets to boxes, places callout labels (scored on edge density of the underlying pixels, overlap with other marks, and distance), then draws in fixed layers: pixel edits, highlights, spotlight, shapes, labels.
- `npm test` runs the test suite with a fake OCR result, so they pass on any platform.

## Limits

- Text targets are macOS-only. On Linux/Windows everything else works; use coordinates.
- OCR finds text, not icons or controls. It can misread look-alike glyphs (`I`/`l`); those still match, with a warning.
- A callout label in a very dense screen may have no free spot. You get a warning; set `"background": true`, a smaller `fontSize`, or `labelAt`.
- `blur` and `pixelate` are cosmetic. Use `redact` for anything that must not be recoverable.
- No MCP server: a CLI plus a skill reaches every agent that has a shell, without spending context on tool schemas.

## Related tools

Looked at before building this: [ainotate](https://pypi.org/project/ainotate/) (Python, AGPL; also captures and builds whole guides - heavier, broader), [image-annotator-mcp](https://github.com/vapvarun/image-annotator-mcp) (Node MCP server, pixel coordinates only). shotmark is deliberately smaller: annotate an existing image, well.

## License

[MIT](LICENSE)
