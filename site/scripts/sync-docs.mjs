// Generates the site content from the repository Markdown. Each page that pages.config.mjs
// publishes is converted by markdown-pages.mjs into src/content/docs/, and each image those pages
// use, plus the favicon, is copied into public/. Both directories are generated and ignored by Git.
// The sync writes nothing and exits with status 1 when a page has an error, such as a broken link.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { favicon, listPages, repoRoot } from "../pages.config.mjs";
import { renderPage } from "./markdown-pages.mjs";

const siteRoot = fileURLToPath(new URL("..", import.meta.url));
const contentDir = path.join(siteRoot, "src", "content", "docs");
const publicDir = path.join(siteRoot, "public");
const directoryEntries = new Map();

/** Returns "file" or "directory" when every segment of a repository path matches the on-disk case. */
function statPath(relativePath) {
  let current = repoRoot;
  for (const segment of relativePath ? relativePath.split("/") : []) {
    let names = directoryEntries.get(current);
    if (!names) {
      try {
        names = new Set(fs.readdirSync(current));
      } catch {
        return undefined;
      }
      directoryEntries.set(current, names);
    }
    if (!names.has(segment)) return undefined;
    current = path.join(current, segment);
  }
  return fs.statSync(current).isDirectory() ? "directory" : "file";
}

/** Creates the parent directory of `file` and returns `file`. */
function withParent(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return file;
}

const pages = listPages();
const site = { pageBySource: new Map(pages.map((page) => [page.source, page])), statPath };
const errors = statPath(favicon) === "file" ? [] : [`pages.config.mjs: the favicon ${favicon} does not exist`];
const assets = new Set([favicon]);
const rendered = pages.map((page) => {
  const result = renderPage(fs.readFileSync(path.join(repoRoot, page.source), "utf8"), page.source, site);
  errors.push(...result.errors);
  for (const asset of result.assets) assets.add(asset);
  return { file: page.file, text: result.text };
});
if (errors.length) {
  console.error(`sync-docs: ${errors.length} problem(s) in the published Markdown:`);
  for (const error of errors) console.error(`  ${error}`);
  process.exit(1);
}
fs.rmSync(contentDir, { recursive: true, force: true });
fs.rmSync(publicDir, { recursive: true, force: true });
for (const { file, text } of rendered) {
  fs.writeFileSync(withParent(path.join(contentDir, ...file.split("/"))), text);
}
for (const asset of assets) {
  fs.copyFileSync(path.join(repoRoot, asset), withParent(path.join(publicDir, ...asset.split("/"))));
}
console.log(`sync-docs: wrote ${rendered.length} pages and ${assets.size} images.`);
