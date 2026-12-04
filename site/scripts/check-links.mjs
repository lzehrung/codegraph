// Checks every internal link in the built site (dist/): each `href` and `src` that stays on the site
// must name a built file, and each `#fragment` must match an element id in the target page.
// External URLs are not fetched. Exits with status 1 when a link is broken.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { base, site } from "../pages.config.mjs";

const distDir = fileURLToPath(new URL("../dist/", import.meta.url));
const siteOrigin = new URL(site).origin;
const TAG = /<[A-Za-z][A-Za-z0-9-]*\s(?:[^<>"']|"[^"]*"|'[^']*')*>/g;
const URL_ATTRIBUTE = /\s(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
const ID_ATTRIBUTE = /\s(?:id|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
const RAW_TEXT_ELEMENT = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;

function listFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? listFiles(file) : [file];
  });
}

function decodeEntities(value) {
  return value
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function attributeValues(html, pattern) {
  const values = [];
  for (const tag of html.replace(RAW_TEXT_ELEMENT, "").match(TAG) ?? []) {
    for (const match of tag.matchAll(pattern)) values.push(decodeEntities(match[1] ?? match[2] ?? match[3]));
  }
  return values;
}

function isUnderBase(pathname) {
  return pathname === base || pathname.startsWith(`${base}/`);
}

/**
 * Maps a site URL path (under `base`) to the built file that serves it, or undefined. Astro writes
 * the 404 route, which its own canonical link names as `404/`, to `404.html`.
 */
function builtFile(pathname) {
  if (!isUnderBase(pathname)) return undefined;
  const relative = decodeURIComponent(pathname.slice(base.length)).replace(/^\/+/, "");
  const isDirectory = !relative || relative.endsWith("/");
  const candidates = isDirectory ? [`${relative}index.html`] : [relative, `${relative}/index.html`];
  if (relative === "404/") candidates.push("404.html");
  return candidates
    .map((candidate) => path.join(distDir, candidate))
    .find((file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
}

function main() {
  if (!fs.existsSync(distDir)) {
    console.error("check-links: dist/ does not exist; run astro build first.");
    process.exit(1);
  }
  const pages = listFiles(distDir).filter((file) => file.endsWith(".html"));
  const idsByFile = new Map();
  const idsOf = (file) => {
    let ids = idsByFile.get(file);
    if (!ids) {
      ids = new Set(attributeValues(fs.readFileSync(file, "utf8"), ID_ATTRIBUTE));
      idsByFile.set(file, ids);
    }
    return ids;
  };
  const broken = [];
  let checked = 0;
  for (const page of pages) {
    const relative = path.relative(distDir, page).split(path.sep).join("/");
    const pageUrl = new URL(`${base}/${relative.replace(/(^|\/)index\.html$/, "$1")}`, siteOrigin);
    for (const value of attributeValues(fs.readFileSync(page, "utf8"), URL_ATTRIBUTE)) {
      let url;
      try {
        url = new URL(value, pageUrl);
      } catch {
        broken.push(`${relative}: ${value} (not a valid URL)`);
        continue;
      }
      // Absolute URLs are external unless they point into this site, like canonical links.
      const absolute = /^[A-Za-z][A-Za-z0-9+.-]*:|^\/\//.test(value);
      if (url.origin !== siteOrigin || (absolute && !isUnderBase(url.pathname))) continue;
      checked++;
      const target = builtFile(url.pathname);
      if (!target) {
        broken.push(`${relative}: ${value} (no built file)`);
        continue;
      }
      const fragment = decodeURIComponent(url.hash.slice(1));
      if (fragment && target.endsWith(".html") && !idsOf(target).has(fragment)) {
        broken.push(`${relative}: ${value} (no element with id "${fragment}")`);
      }
    }
  }
  if (broken.length) {
    console.error(`check-links: ${broken.length} broken internal link(s):`);
    for (const link of broken) console.error(`  ${link}`);
    process.exit(1);
  }
  console.log(`check-links: ${checked} internal links in ${pages.length} pages resolve.`);
}

main();
