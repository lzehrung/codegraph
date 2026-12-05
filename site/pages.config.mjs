// Selects the repository Markdown that the site publishes, gives each file a route, and builds the
// sidebar. scripts/sync-docs.mjs and astro.config.mjs both read this module, so a page and its
// sidebar entry come from the same list.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const site = "https://lzehrung.github.io";
export const base = "/codegraph";
export const repository = "https://github.com/lzehrung/codegraph";
export const branch = "main";
export const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/** Repository image that the site also serves as its favicon. */
export const favicon = "assets/codegraph-logo.png";

/** Root files published as pages. `README.md` is the home page. */
const rootPages = ["README.md", "CONTRIBUTING.md"];

/** Directories whose Markdown files (not subdirectories) are published as pages. */
const pageDirectories = ["docs", "docs/coverage", "docs/benchmarks"];

/**
 * Sidebar groups in display order. A top-level `docs/*.md` file that no group lists goes to the
 * `unlisted` group, so a new guide appears without a change here.
 */
const sidebarGroups = [
  { label: "Getting started", pages: ["docs/installation.md"] },
  {
    label: "Using",
    pages: [
      "docs/cli.md",
      "docs/mcp.md",
      "docs/agent-workflows.md",
      "docs/search.md",
      "docs/chunking.md",
      "docs/library-api.md",
    ],
  },
  {
    label: "Concepts",
    pages: [
      "docs/how-it-works.md",
      "docs/caching-and-graphs.md",
      "docs/language-parity.md",
      "docs/scenario-catalog.md",
    ],
  },
  { label: "More guides", unlisted: true },
  { label: "Contributing", pages: ["docs/adding-language-support.md", "CONTRIBUTING.md"] },
  {
    label: "Reference",
    directories: [
      { label: "Coverage", directory: "docs/coverage" },
      { label: "Benchmarks", directory: "docs/benchmarks" },
    ],
  },
];

function slugify(name) {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  if (!slug) throw new Error(`Cannot make a page route from the file name "${name}".`);
  return slug;
}

function markdownFiles(directory) {
  return fs
    .readdirSync(path.join(repoRoot, directory), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => `${directory}/${entry.name}`)
    .sort();
}

/**
 * Maps a repository Markdown path to its route (relative to `base`, without slashes) and its file
 * in `src/content/docs/`. The `docs/` prefix is dropped and a `README.md` becomes its directory's
 * index page: `docs/cli.md` is `cli`, `docs/coverage/README.md` is `coverage`, `README.md` is "".
 */
function pageFor(source) {
  const segments = source
    .replace(/^docs\//, "")
    .replace(/\.md$/, "")
    .split("/");
  const name = segments.pop();
  const directory = segments.map(slugify);
  if (name === "README") {
    return { source, route: directory.join("/"), file: [...directory, "index.md"].join("/") };
  }
  const route = [...directory, slugify(name)].join("/");
  return { source, route, file: `${route}.md` };
}

/** Lists every published page as `{ source, route, file }`, in sidebar-independent order. */
export function listPages() {
  const pages = [...rootPages, ...pageDirectories.flatMap(markdownFiles)].map(pageFor);
  const sourceByRoute = new Map();
  for (const page of pages) {
    const other = sourceByRoute.get(page.route);
    if (other) throw new Error(`${other} and ${page.source} both map to the route "/${page.route}/".`);
    sourceByRoute.set(page.route, page.source);
  }
  return pages;
}

/** Returns the absolute site path of a page route, with `base` and a trailing slash. */
export function routeHref(route) {
  return route ? `${base}/${route}/` : `${base}/`;
}

function isReadme(source) {
  return path.posix.basename(source) === "README.md";
}

/**
 * Builds the Starlight sidebar. Throws when a group lists a file that is not a published page, or
 * when a published page has no place in the sidebar.
 */
export function sidebar(pages) {
  const pageBySource = new Map(pages.map((page) => [page.source, page]));
  const listed = new Set(sidebarGroups.flatMap((group) => group.pages ?? []));
  const placed = new Set(["README.md"]);
  const slugOf = (source) => {
    const page = pageBySource.get(source);
    if (!page) throw new Error(`The sidebar lists ${source}, which is not a published page.`);
    placed.add(source);
    return page.route;
  };
  const items = [{ label: "Overview", slug: "index" }];
  for (const group of sidebarGroups) {
    if (group.pages) {
      items.push({ label: group.label, items: group.pages.map(slugOf) });
      continue;
    }
    if (group.unlisted) {
      const unlisted = pages.filter((page) => /^docs\/[^/]+$/.test(page.source) && !listed.has(page.source));
      if (unlisted.length) items.push({ label: group.label, items: unlisted.map((page) => slugOf(page.source)) });
      continue;
    }
    items.push({
      label: group.label,
      collapsed: true,
      items: group.directories.map(({ label, directory }) => {
        const inDirectory = pages.filter((page) => path.posix.dirname(page.source) === directory);
        inDirectory.sort((a, b) => Number(isReadme(b.source)) - Number(isReadme(a.source)));
        return { label, items: inDirectory.map((page) => slugOf(page.source)) };
      }),
    });
  }
  const missing = pages.filter((page) => !placed.has(page.source)).map((page) => page.source);
  if (missing.length) throw new Error(`No sidebar group places ${missing.join(", ")}.`);
  return items;
}
