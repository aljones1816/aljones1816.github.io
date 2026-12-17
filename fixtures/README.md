# Fixtures

`content/` is a snapshot of the site's Markdown as it was on 17 December 2026, when the content
moved into Survey Studio. **It is test data, not the site's content.** The live content is in the
studio, and the deploy workflow pulls it from there (`scripts/content.mjs pull`).

It is used for:

- pull-request checks and builds without Cloudflare credentials (`npm run content:fixtures`; `npm run
  dev`, `build` and `check` copy it automatically when `src/content/` is empty);
- the studio's tests and its in-browser demo library (`studio/app/src/api/seed.ts`).

Editing it changes nothing on alanjones.dev. It may drift from the live content over time; refresh it
from a pull (`npm run content:pull`, then copy `src/content/*/*.md` here) when that matters.
