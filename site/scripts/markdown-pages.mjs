// Converts one repository Markdown file into a Starlight page. scripts/sync-docs.mjs applies it to
// every file that pages.config.mjs publishes.
//
// The page gets front matter: the title from the first H1 (which leaves the body), a description
// from the introduction paragraph, and an editUrl for the source file. Relative links outside fenced
// code, code spans, and HTML comments are rewritten:
// - a published page becomes its site route, keeping `?query` and `#anchor`;
// - an image file becomes a site asset, which the caller copies into public/;
// - any other repository file or directory becomes a GitHub URL on the main branch;
// - a target that does not exist with the exact case, or lies outside the repository, is an error.
import path from "node:path";
import { base, branch, repository, routeHref } from "../pages.config.mjs";

const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const IMAGE_EXTENSIONS = new Set([".avif", ".gif", ".ico", ".jpeg", ".jpg", ".png", ".svg", ".webp"]);
const FENCE_OPEN = /^[ \t]*(?:>[ \t]*)*(`{3,}(?=[^`]*$)|~{3,})/;
const FENCE_CLOSE = /^[ \t]*(?:>[ \t]*)*(`{3,}|~{3,})[ \t]*$/;
const DEFINITION = /[ \t]*(?:>[ \t]*)*\[(?!\^)(?:[^\]\\\n]|\\.)+\]:[ \t]*(?:\n[ \t]*)?/y;
const HTML_TAG = /<[A-Za-z][A-Za-z0-9-]*(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/y;
const HTML_URL_ATTRIBUTE = /(\s(?:href|src)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
const ATX_H1 = /^ {0,3}#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/m;
const DESCRIPTION_LIMIT = 160;

function encodePath(relativePath) {
  return relativePath.split("/").map(encodeURIComponent).join("/");
}

function githubUrl(kind, relativePath) {
  return relativePath ? `${repository}/${kind}/${branch}/${encodePath(relativePath)}` : `${repository}/tree/${branch}`;
}

/** Splits Markdown into fenced code blocks and the prose between them, as `{ start, end, code }`. */
function splitFencedCode(text) {
  const segments = [];
  let fence;
  let segmentStart = 0;
  let lineStart = 0;
  while (lineStart < text.length) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const nextLine = newline === -1 ? text.length : newline + 1;
    const line = text.slice(lineStart, lineEnd);
    if (!fence) {
      const open = FENCE_OPEN.exec(line);
      if (open) {
        segments.push({ start: segmentStart, end: lineStart, code: false });
        fence = { marker: open[1][0], length: open[1].length };
        segmentStart = lineStart;
      }
    } else {
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1][0] === fence.marker && close[1].length >= fence.length) {
        segments.push({ start: segmentStart, end: nextLine, code: true });
        fence = undefined;
        segmentStart = nextLine;
      }
    }
    lineStart = nextLine;
  }
  segments.push({ start: segmentStart, end: text.length, code: Boolean(fence) });
  return segments.filter((segment) => segment.end > segment.start);
}

/** True when the line break at `index` starts a blank line, which ends any inline span. */
function startsBlankLine(text, index) {
  let next = index + 1;
  while (text[next] === " " || text[next] === "\t") next++;
  return next >= text.length || text[next] === "\n";
}

/** Returns the end of the code span that starts at `start`, or the end of its backtick run if unclosed. */
function codeSpanEnd(text, start) {
  let runEnd = start;
  while (text[runEnd] === "`") runEnd++;
  const length = runEnd - start;
  let index = runEnd;
  while (index < text.length) {
    if (text[index] === "`") {
      let closeEnd = index;
      while (text[closeEnd] === "`") closeEnd++;
      if (closeEnd - index === length) return closeEnd;
      index = closeEnd;
      continue;
    }
    if (text[index] === "\n" && startsBlankLine(text, index)) break;
    index++;
  }
  return runEnd;
}

/** Returns the index after the link destination that starts at `start`, or -1. */
function destinationEnd(text, start) {
  if (text[start] === "<") {
    const close = text.indexOf(">", start + 1);
    const valid = close !== -1 && !text.slice(start + 1, close).includes("\n");
    return valid ? close + 1 : -1;
  }
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const char = text[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (/\s/.test(char)) break;
    if (char === "(") depth++;
    if (char === ")") {
      if (!depth) break;
      depth--;
    }
    index++;
  }
  return index;
}

function skipWhitespace(text, start) {
  let index = start;
  while (index < text.length && /\s/.test(text[index])) index++;
  return index;
}

/**
 * Parses the inline link or image (`[text](destination "title")`) that starts at `start`. Returns
 * the link text and destination ranges, or undefined when the brackets do not form an inline link.
 */
function parseInlineLink(text, start) {
  const textStart = start + (text[start] === "!" ? 2 : 1);
  let depth = 1;
  let index = textStart;
  while (index < text.length) {
    const char = text[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "`") {
      index = codeSpanEnd(text, index);
      continue;
    }
    if (char === "\n" && startsBlankLine(text, index)) return undefined;
    if (char === "[") depth++;
    if (char === "]" && !--depth) break;
    index++;
  }
  if (depth || text[index + 1] !== "(") return undefined;
  const textEnd = index;
  const destinationStart = skipWhitespace(text, textEnd + 2);
  const end = destinationEnd(text, destinationStart);
  if (end === -1) return undefined;
  let close = skipWhitespace(text, end);
  const titleClose = { '"': '"', "'": "'", "(": ")" }[text[close]];
  if (titleClose && close > end) {
    let titleEnd = close + 1;
    while (titleEnd < text.length && text[titleEnd] !== titleClose) titleEnd += text[titleEnd] === "\\" ? 2 : 1;
    if (titleEnd >= text.length) return undefined;
    close = skipWhitespace(text, titleEnd + 1);
  }
  if (text[close] !== ")") return undefined;
  return { textStart, textEnd, destinationStart, destinationEnd: end, end: close + 1 };
}

/** Rewrites one link destination for the site; see the rules at the top of this file. */
function rewriteDestination(destination, context, offset) {
  const angle = destination.startsWith("<") && destination.endsWith(">");
  const url = angle ? destination.slice(1, -1) : destination;
  if (!url || url.startsWith("#") || url.startsWith("//") || URL_SCHEME.test(url)) return destination;
  const suffixStart = url.search(/[?#]/);
  const rawPath = suffixStart === -1 ? url : url.slice(0, suffixStart);
  const suffix = suffixStart === -1 ? "" : url.slice(suffixStart);
  const fail = (reason) => {
    context.errors.push(`${context.source}:${context.lineAt(offset)}: link "${url}" ${reason}`);
    return destination;
  };
  let target;
  try {
    target = decodeURIComponent(rawPath.replace(/\\([!-/:-@[-`{-~])/g, "$1"));
  } catch {
    return fail("is not a valid URL path");
  }
  const joined = target.startsWith("/")
    ? path.posix.normalize(target.slice(1) || ".")
    : path.posix.join(path.posix.dirname(context.source), target);
  const resolved = joined === "." ? "" : joined.replace(/\/$/, "");
  if (resolved === ".." || resolved.startsWith("../")) return fail("points outside the repository");
  const page = context.pageBySource.get(resolved);
  const kind = page ? "page" : context.statPath(resolved);
  let rewritten;
  if (kind === "page") {
    rewritten = routeHref(page.route);
  } else if (kind === "directory") {
    const index = context.pageBySource.get(resolved ? `${resolved}/README.md` : "README.md");
    rewritten = index ? routeHref(index.route) : githubUrl("tree", resolved);
  } else if (kind !== "file") {
    return fail("does not match a repository file or directory (check the case)");
  } else if (IMAGE_EXTENSIONS.has(path.posix.extname(resolved).toLowerCase())) {
    context.assets.add(resolved);
    rewritten = `${base}/${encodePath(resolved)}`;
  } else {
    rewritten = githubUrl("blob", resolved);
  }
  return angle ? `<${rewritten}${suffix}>` : `${rewritten}${suffix}`;
}

function rewriteHtmlTag(tag, context, offset) {
  return tag.replace(HTML_URL_ATTRIBUTE, (attribute, prefix, doubleQuoted, singleQuoted, unquoted, index) => {
    const rewritten = rewriteDestination(doubleQuoted ?? singleQuoted ?? unquoted, context, offset + index);
    if (doubleQuoted !== undefined) return `${prefix}"${rewritten}"`;
    if (singleQuoted !== undefined) return `${prefix}'${rewritten}'`;
    return `${prefix}${rewritten}`;
  });
}

/**
 * Rewrites the link destinations in Markdown prose: inline links and images, reference
 * definitions, and `href`/`src` attributes of raw HTML tags. Code spans, HTML comments, and
 * backslash-escaped characters are copied unchanged. `offset` is the position of `text` in the
 * source file, for error locations.
 */
function rewriteProse(text, offset, context) {
  let output = "";
  let copied = 0;
  let index = 0;
  const emit = (end, replacement) => {
    output += text.slice(copied, index) + replacement;
    index = end;
    copied = end;
  };
  while (index < text.length) {
    const char = text[index];
    if (index === 0 || text[index - 1] === "\n") {
      DEFINITION.lastIndex = index;
      const definition = DEFINITION.exec(text);
      const start = definition ? index + definition[0].length : index;
      const end = definition ? destinationEnd(text, start) : -1;
      if (end > start) {
        emit(end, definition[0] + rewriteDestination(text.slice(start, end), context, offset + start));
        continue;
      }
    }
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "`") {
      index = codeSpanEnd(text, index);
      continue;
    }
    if (text.startsWith("<!--", index)) {
      const close = text.indexOf("-->", index + 4);
      index = close === -1 ? text.length : close + 3;
      continue;
    }
    if (char === "<") {
      HTML_TAG.lastIndex = index;
      const tag = HTML_TAG.exec(text);
      if (tag) {
        emit(index + tag[0].length, rewriteHtmlTag(tag[0], context, offset + index));
        continue;
      }
    }
    const link = char === "[" || (char === "!" && text[index + 1] === "[") ? parseInlineLink(text, index) : undefined;
    if (link) {
      const label = rewriteProse(text.slice(link.textStart, link.textEnd), offset + link.textStart, context);
      const destination = text.slice(link.destinationStart, link.destinationEnd);
      const replacement =
        text.slice(index, link.textStart) +
        label +
        text.slice(link.textEnd, link.destinationStart) +
        rewriteDestination(destination, context, offset + link.destinationStart) +
        text.slice(link.destinationEnd, link.end);
      emit(link.end, replacement);
      continue;
    }
    index++;
  }
  return output + text.slice(copied);
}

function proseText(markdown) {
  return markdown
    .replace(/<[^>]*>/g, "")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])\*([^*\s][^*]*)\*(?![\w*])/g, "$1$2")
    .replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

/** Converts inline Markdown to plain text for front matter. Code span contents stay literal. */
function plainText(markdown) {
  const withoutLinks = markdown.replace(/!?\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/g, "$1");
  let text = "";
  let copied = 0;
  for (const span of withoutLinks.matchAll(/(`+)(.+?)\1(?!`)/gs)) {
    text += proseText(withoutLinks.slice(copied, span.index)) + span[2].trim();
    copied = span.index + span[0].length;
  }
  return (text + proseText(withoutLinks.slice(copied))).replace(/\s+/g, " ").trim();
}

/** Finds the first ATX level-1 heading in prose; returns its text and the source range to remove. */
function findTitle(text) {
  for (const segment of splitFencedCode(text)) {
    if (segment.code) continue;
    const heading = ATX_H1.exec(text.slice(segment.start, segment.end));
    if (!heading) continue;
    const start = segment.start + heading.index;
    let end = start + heading[0].length;
    if (text[end] === "\n") end++;
    if (text[end] === "\n") end++;
    return { title: plainText(heading[1]), start, end };
  }
  return undefined;
}

/** True when a block is ordinary paragraph text, not a list, table, quote, HTML, image, or rule. */
function isParagraph(block) {
  return !/^(?: {4}|\t|[ \t]*(?:<|\||>|[-*+][ \t]|\d+[.)][ \t]|!\[|\[[^\]]*\]:|[-*_]{3,}[ \t]*$))/.test(block);
}

/** Keeps the leading sentences that fit in DESCRIPTION_LIMIT characters, or cuts at a word. */
function shorten(paragraph) {
  if (paragraph.length <= DESCRIPTION_LIMIT) return paragraph;
  let description = "";
  for (const sentence of paragraph.split(/(?<=[.!?])\s+/)) {
    const next = description ? `${description} ${sentence}` : sentence;
    if (next.length > DESCRIPTION_LIMIT) break;
    description = next;
  }
  if (description) return description;
  const cut = paragraph.lastIndexOf(" ", DESCRIPTION_LIMIT - 3);
  return `${paragraph.slice(0, cut > 0 ? cut : DESCRIPTION_LIMIT - 3).replace(/[\s,;:]+$/, "")}...`;
}

/** Uses the introduction (the first paragraph before any heading) as the description, if there is one. */
function findDescription(text) {
  for (const segment of splitFencedCode(text)) {
    if (segment.code) continue;
    for (const block of text.slice(segment.start, segment.end).split(/\n[ \t]*\n/)) {
      const candidate = block.replace(/^(?:[ \t]*\n)+/, "");
      if (/^[ \t]*#/.test(candidate)) return undefined;
      if (candidate.trim() && isParagraph(candidate)) return shorten(plainText(candidate));
    }
  }
  return undefined;
}

function lineLocator(text) {
  const lineStarts = [0];
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    lineStarts.push(index + 1);
  }
  return (offset) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (lineStarts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
}

/**
 * Converts the Markdown `text` of the repository file `source` into a Starlight page.
 * `site.pageBySource` maps each published source path to its page (`{ route }`), and
 * `site.statPath(relativePath)` returns "file", "directory", or undefined for a repository path,
 * matching case exactly. Returns the page text, the image paths it uses, and its errors.
 */
export function renderPage(text, source, site) {
  const markdown = text.replace(/\r\n?/g, "\n");
  const context = { ...site, source, assets: new Set(), errors: [], lineAt: lineLocator(markdown) };
  const result = () => ({ text: "", assets: [...context.assets], errors: context.errors });
  if (markdown.startsWith("---\n")) {
    context.errors.push(`${source}:1: has front matter, which the site generates; remove it`);
    return result();
  }
  const body = splitFencedCode(markdown)
    .map(({ start, end, code }) => {
      const segment = markdown.slice(start, end);
      return code ? segment : rewriteProse(segment, start, context);
    })
    .join("");
  const title = findTitle(body);
  if (!title) {
    context.errors.push(`${source}:1: has no level-1 heading to use as the page title`);
    return result();
  }
  const content = body.slice(0, title.start) + body.slice(title.end);
  const description = findDescription(content);
  const frontMatter = [
    "---",
    `# Generated from ${source} by scripts/sync-docs.mjs. Edit the source file instead.`,
    `title: ${JSON.stringify(title.title)}`,
    ...(description ? [`description: ${JSON.stringify(description)}`] : []),
    `editUrl: ${JSON.stringify(`${repository}/edit/${branch}/${encodePath(source)}`)}`,
    "---",
    "",
  ];
  return { ...result(), text: frontMatter.join("\n") + content };
}
