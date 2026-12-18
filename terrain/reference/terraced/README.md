# Terraced relief — approved reference (Dec 2026 handoff)

Not deployed. The approved stacked-plate mock and its reference renderer, kept for golden
comparisons (`scripts/terraced-golden.mjs`) and review.

- `IMPLEMENTATION.md` — the handoff brief and acceptance criteria.
- `approved-homepage.html` — the approved interactive mock (synthetic terrain, toy sun).
- `approved-renderer.js` — the mock's renderer; `render-golden.cjs` reproduces its frames as PPM:
  `node terrain/reference/terraced/render-golden.cjs <out-dir> modernist`.
- `palettes.json` — the catalog as handed off (production copy:
  `src/components/terrain/render/terraced/palettes.json`).
