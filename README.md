# alanjones.dev

The personal site of Alan Jones. Static site built with [Astro](https://astro.build),
TypeScript, hand-written CSS and Markdown content collections. Design and intent are
described in [`docs/SPEC.md`](docs/SPEC.md).

## Requirements

- Node.js 22.23 or newer (Astro 7 requires it), npm 10+

## Commands

| Command | What it does |
|---|---|
| `npm ci` | Install exact dependencies from the lockfile |
| `npm run dev` | Dev server at http://localhost:4321. Drafts are visible and marked |
| `npm run build` | Production build into `dist/`. Drafts are excluded |
| `npm run preview` | Serve the built `dist/` locally |
| `npm run check` | Type-check `.astro` and `.ts` files (`astro check`) |
| `SHOW_DRAFTS=true npm run build` | Private review build that includes drafts. Never deploy it |

## Deployment

Hosted on **GitHub Pages** at https://alanjones.dev, deployed by
[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml):

- **Pull requests** to `main`/`master`: install, type-check and build only. Nothing is deployed.
- **Pushes** to `main`/`master` (or a manual run): the same build, then `dist/` is uploaded
  as a Pages artifact and deployed with `actions/deploy-pages`.

One-time repository settings (already in place for the old site):

1. *Settings → Pages → Build and deployment → Source*: **GitHub Actions**.
2. *Settings → Pages → Custom domain*: `alanjones.dev` (with HTTPS enforced). Because the
   site is deployed from an Actions artifact, no `CNAME` file is needed in the repo.

The build needs no secrets or environment variables. The site has no analytics.

`api/` and `vercel.json` hold a small, separate Vercel serverless function from the
previous site; they are not part of the Pages build.

## Adding content

See [`CLAUDE.md`](CLAUDE.md#adding-content) for the full guide. In short:

- **A note:** add `src/content/notes/<slug>.md` with `title`, `description`, `date`, `tags`.
  Set `draft: true` until it's ready.
- **A project:** add `src/content/projects/<slug>.md`; list its id in
  `src/content/pages/home.md` → `selectedWork.projects` to feature it.
- **A workbench entry:** add `src/content/workbench/<slug>.md`.
- **Homepage, Now, About, Colophon copy:** edit the files in `src/content/pages/`.
