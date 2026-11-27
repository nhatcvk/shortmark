# Evaluation

`npm test` checks the code. This checks the pictures: does a mark land where a person asked for it, and would a technical writer publish the result as it is?

```
npm run eval          # render the test pages, run every case, check against ground truth
node eval/run.mjs C   # only the cases whose id starts with C
```

Needs Google Chrome (set `CHROME` to its binary if it is not in `/Applications`) and macOS for the OCR-based targets.

## What it does

1. **`capture.mjs`** renders the pages in `pages/` with headless Chrome at an exact viewport and device pixel ratio, and records where every element really is (`shots/<page>.png` and `shots/<page>.rects.json`). The pages cover a light settings form, a dark retina dashboard, a dense table, a Vietnamese checkout with a gradient button, a 3x phone login, a modal, a code editor, a gradient landing page, a Japanese settings page, an icon-only toolbar and a chat.
2. **`cases.mjs`** holds the cases: a request in plain words, the spec an agent would write for it, and ground-truth checks (`frame` hugs the element, `covers`, `contains`, `coversText`, `inside`, arrow `tip` / `tail`). `"@key"` in a spec or check is an element's real rectangle.
3. **`run.mjs`** runs each case through the CLI, writes `out/<id>.png`, and checks: the ground truth, that no label or badge covers page text, and that no label sits on a control. It ends with `N/M cases pass the ground-truth checks` and writes `judge.json`.

## The second opinion

Geometry cannot say whether a picture reads well. For that, hand `judge.json` to one fresh agent with the brief in [`JUDGE.md`](JUDGE.md): it opens every image, zooms on every mark (`node eval/crop.mjs <image> <x,y,w,h> <out.png>`), and returns PASS or FAIL with a reason per case. It must not see the specs or the source, only the request and the picture.

Use both. The numeric checks are exact and repeatable; the judge finds what they cannot measure (a label that splits a row, a badge that reads as belonging to its neighbour) but varies a little from run to run, so read its reasons, not just its count.
