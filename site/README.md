# Codegraph docs site

This directory builds the [Codegraph documentation site](https://lzehrung.github.io/codegraph/) with [Astro Starlight](https://starlight.astro.build/). The site has no hand-written pages: every page comes from Markdown in the repository. `.github/workflows/docs-site.yml` builds the site for pull requests and deploys it to GitHub Pages from `main`.

## Build and preview

The site has its own `package.json` and `package-lock.json` and is not an npm workspace of the repository. It needs Node.js 22.23.4 or newer.

```bash
cd site
npm ci
npm test         # page selection, sidebar, and link rewriting
npm run build    # sync the Markdown, build dist/, then check every internal link
npm run preview  # serve dist/ at http://localhost:4321/codegraph/
npm run dev      # sync once, then start the dev server
```

After you edit a source file, run `npm run sync` or restart `npm run dev`.

## Content sync

`scripts/sync-docs.mjs` runs before `astro build` and `astro dev`. It writes `src/content/docs/` and `public/`. Both directories are generated and ignored by Git: edit the source files, never these directories.

- Pages: `README.md` (the home page), `CONTRIBUTING.md`, every top-level `docs/*.md` file, and the reports in `docs/coverage/` and `docs/benchmarks/`. `pages.config.mjs` selects them and sets the sidebar groups. A new top-level `docs/*.md` file appears under "More guides" until a group lists it.
- Not published: `docs/plans/`, `CHANGELOG.md`, `PUBLISHING.md`, and all other repository files. Links to them go to GitHub.
- Front matter: the title is the first `#` heading, which is removed from the body. The description is the introduction paragraph, and the edit link opens the source file on GitHub.
- Links outside code: a link to a published page becomes its site route and keeps its anchor. A linked image is copied into `public/`. A link to another repository file or directory becomes a GitHub URL on `main`.
- A relative link to a path that does not exist, with the exact case, stops the sync and names the file and line.

After the build, `scripts/check-links.mjs` checks that every internal link and anchor in `dist/` resolves.
