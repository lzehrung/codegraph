import assert from "node:assert/strict";
import { test } from "node:test";
import { listPages, sidebar } from "../pages.config.mjs";
import { renderPage } from "./markdown-pages.mjs";

const github = "https://github.com/lzehrung/codegraph";
const pageBySource = new Map([
  ["README.md", { route: "" }],
  ["docs/cli.md", { route: "cli" }],
  ["docs/coverage/README.md", { route: "coverage" }],
]);
const files = new Set(["AGENTS.md", "assets/logo.png", "docs/my notes.md", "docs/plans/plan.md", "src/index.ts"]);
const directories = new Set(["", "assets", "docs", "docs/coverage", "docs/plans", "src"]);

function statPath(relativePath) {
  if (directories.has(relativePath)) return "directory";
  if (files.has(relativePath)) return "file";
  return undefined;
}

function render(body, source = "docs/guide.md") {
  return renderPage(`# Guide\n\n${body}\n`, source, { pageBySource, statPath });
}

test("publishes README, CONTRIBUTING, and docs pages, but not plans or root release files", () => {
  const routes = new Map(listPages().map((page) => [page.source, page.route]));
  assert.equal(routes.get("README.md"), "");
  assert.equal(routes.get("CONTRIBUTING.md"), "contributing");
  assert.equal(routes.get("docs/cli.md"), "cli");
  assert.equal(routes.get("docs/coverage/README.md"), "coverage");
  assert.equal(routes.get("docs/benchmarks/paired.md"), "benchmarks/paired");
  const unpublished = /^(docs\/plans\/|CHANGELOG\.md|PUBLISHING\.md|AGENTS\.md)/;
  for (const source of routes.keys()) assert.doesNotMatch(source, unpublished);
});

function sidebarSlugs(items) {
  return items.flatMap((item) => {
    if (typeof item === "string") return [item];
    return item.items ? sidebarSlugs(item.items) : [item.slug];
  });
}

test("places every page in the sidebar once and puts unlisted top-level docs in More guides", () => {
  const pages = listPages();
  const slugs = sidebarSlugs(sidebar(pages));
  assert.deepEqual([...slugs].sort(), pages.map((page) => page.route || "index").sort());

  const withNewGuide = [...pages, { source: "docs/new-guide.md", route: "new-guide", file: "new-guide.md" }];
  const moreGuides = sidebar(withNewGuide).find((item) => item.label === "More guides");
  assert.ok(moreGuides?.items.includes("new-guide"));
  assert.ok(!moreGuides.items.includes("cli"));
  const listedOnly = pages.filter((page) => !moreGuides.items.includes(page.route));
  assert.ok(!sidebar(listedOnly).some((item) => item.label === "More guides"));

  const withoutCli = pages.filter((page) => page.source !== "docs/cli.md");
  assert.throws(() => sidebar(withoutCli), /docs\/cli\.md/);
});

test("lists the chunking guide under Using, between the search and library pages", () => {
  const pages = listPages();
  assert.equal(new Map(pages.map((page) => [page.source, page.route])).get("docs/chunking.md"), "chunking");
  const using = sidebar(pages).find((item) => item.label === "Using");
  assert.deepEqual(using?.items, ["cli", "mcp", "agent-workflows", "search", "chunking", "library-api"]);
});

test("rewrites links to published pages and keeps anchors and queries", () => {
  const { text, errors } = render(
    "See [CLI](./cli.md#symbols), [home](../README.md), [coverage](coverage/), and [raw](cli.md?plain=1).",
  );
  assert.deepEqual(errors, []);
  assert.match(text, /\[CLI\]\(\/codegraph\/cli\/#symbols\)/);
  assert.match(text, /\[home\]\(\/codegraph\/\)/);
  assert.match(text, /\[coverage\]\(\/codegraph\/coverage\/\)/);
  assert.match(text, /\[raw\]\(\/codegraph\/cli\/\?plain=1\)/);
});

test("links other repository files and directories to GitHub on main", () => {
  const { text, errors } = render(
    "[rules](../AGENTS.md#semantic-accuracy-bar), [plan](plans/plan.md), [source](../src), " +
      '[entry](/src/index.ts "Entry point"), and [notes](<my notes.md>).',
  );
  assert.deepEqual(errors, []);
  assert.match(text, new RegExp(`\\[rules\\]\\(${github}/blob/main/AGENTS\\.md#semantic-accuracy-bar\\)`));
  assert.match(text, new RegExp(`\\[plan\\]\\(${github}/blob/main/docs/plans/plan\\.md\\)`));
  assert.match(text, new RegExp(`\\[source\\]\\(${github}/tree/main/src\\)`));
  assert.match(text, new RegExp(`\\[entry\\]\\(${github}/blob/main/src/index\\.ts "Entry point"\\)`));
  assert.match(text, new RegExp(`\\[notes\\]\\(<${github}/blob/main/docs/my%20notes\\.md>\\)`));
});

test("serves images from the site, including raw HTML and images inside links", () => {
  const { text, errors, assets } = render(
    '<p align="center"><img src="../assets/logo.png" width="300"><a href="./cli.md">CLI</a></p>\n\n' +
      "[![logo](../assets/logo.png)](./cli.md)",
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(assets, ["assets/logo.png"]);
  assert.match(text, /<img src="\/codegraph\/assets\/logo\.png" width="300"><a href="\/codegraph\/cli\/">/);
  assert.match(text, /\[!\[logo\]\(\/codegraph\/assets\/logo\.png\)\]\(\/codegraph\/cli\/\)/);
});

test("leaves code, comments, escapes, external links, anchors, and footnotes unchanged", () => {
  const body = [
    'Inline `[x](./missing.md)` and `<a href="./missing.md">`, and ``[y](./missing.md) ` ``.',
    "",
    "```md",
    "[x](./missing.md)",
    "```",
    "",
    "~~~html",
    '<img src="./missing.png">',
    "",
    "[x](./missing.md)",
    "~~~",
    "",
    "<!-- [x](./missing.md) -->",
    "",
    "[web](https://example.com/a.md), [mail](mailto:a@example.com), [top](#guide), \\[no](./missing.md), and a note[^1].",
    "",
    "[^1]: Footnote text.",
  ].join("\n");
  const { text, errors, assets } = render(body);
  assert.deepEqual(errors, []);
  assert.deepEqual(assets, []);
  assert.ok(text.endsWith(`${body}\n`));
});

test("rewrites reference definitions", () => {
  const { text, errors } = render("Read the [CLI][cli].\n\n[cli]: ./cli.md#exit-codes");
  assert.deepEqual(errors, []);
  assert.match(text, /^\[cli\]: \/codegraph\/cli\/#exit-codes$/m);
});

test("reports a missing, miscased, or outside target with its line", () => {
  const { errors } = render("[a](./missing.md)\n[b](./CLI.md)\n[c](../../outside.md)\n[d](%E0%A4%A.md)");
  assert.deepEqual(errors, [
    'docs/guide.md:3: link "./missing.md" does not match a repository file or directory (check the case)',
    'docs/guide.md:4: link "./CLI.md" does not match a repository file or directory (check the case)',
    'docs/guide.md:5: link "../../outside.md" points outside the repository',
    'docs/guide.md:6: link "%E0%A4%A.md" is not a valid URL path',
  ]);
});

test("adds front matter from the first H1, the introduction, and the source path", () => {
  const { text, errors } = renderPage(
    "# The `codegraph` guide\n\nAn **intro** with a [link](./cli.md).\n\n## Usage\n\nMore text.\n",
    "docs/guide.md",
    { pageBySource, statPath },
  );
  assert.deepEqual(errors, []);
  assert.equal(
    text,
    [
      "---",
      "# Generated from docs/guide.md by scripts/sync-docs.mjs. Edit the source file instead.",
      'title: "The codegraph guide"',
      'description: "An intro with a link."',
      `editUrl: "${github}/edit/main/docs/guide.md"`,
      "---",
      "An **intro** with a [link](/codegraph/cli/).",
      "",
      "## Usage",
      "",
      "More text.",
      "",
    ].join("\n"),
  );
});

test("omits the description without an introduction and rejects a page without an H1", () => {
  const withoutIntro = renderPage("# Title\n\n## Section\n\nText.\n", "docs/guide.md", { pageBySource, statPath });
  assert.deepEqual(withoutIntro.errors, []);
  assert.doesNotMatch(withoutIntro.text, /^description:/m);
  const withoutTitle = renderPage("## Section\n\nText.\n", "docs/guide.md", { pageBySource, statPath });
  assert.deepEqual(withoutTitle.errors, ["docs/guide.md:1: has no level-1 heading to use as the page title"]);
});
