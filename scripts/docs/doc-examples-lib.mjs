const MARKER = /^<!-- example:([a-z0-9]+(?:-[a-z0-9]+)*):(start|end) -->$/u;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const SEPARATOR = String.raw`(?:/|\\{1,2})`;

function replaceRoot(text, root, display) {
  const prefix = root
    .split(/[/\\]/u)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join(SEPARATOR);
  const suffix = String.raw`(${SEPARATOR}[^\s:"'<>()[\]{}|]*)?`;
  const path = new RegExp(String.raw`(?<![\w/\\])${prefix}${suffix}(?![\w./\\-])`, "gu");
  return text.replace(path, (_whole, tail) => {
    if (!tail) return display || ".";
    const relative = tail.replace(/\\+/gu, "/");
    return display ? `${display}${relative}` : relative.slice(1);
  });
}

/** Normalizes only presentation data; answer coordinates, counts, and fingerprint labels remain. */
export function normalizeExample(text, { projectRoot, tempRoot } = {}) {
  let normalized = text.replace(/\r\n?/gu, "\n");
  if (projectRoot) normalized = replaceRoot(normalized, projectRoot, "");
  if (tempRoot) normalized = replaceRoot(normalized, tempRoot, "<tmp>");
  return normalized
    .replace(/\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?\b/gu, "<date>")
    .replace(/\b((?:work|persisted):[\w-]+:)[0-9a-f]{16}\b/giu, "$1<hash>")
    .replace(/\b(?:[0-9a-f]{40}|[0-9a-f]{64})\b/giu, "<hash>")
    .replace(/\b\d+(?:\.\d+)?(?=[ \t]*(?:ms|s)\b)/gu, "<time>")
    .replace(/("(?:wallMs|elapsedMs|durationMs)"\s*:\s*)\d+(?:\.\d+)?/gu, '$1"<time>"')
    .replace(/^\n+|\s+$/gu, "");
}

function exampleBlocks(lines) {
  const blocks = new Map();
  let open;
  let fence;
  for (const [index, raw] of lines.entries()) {
    const line = raw.replace(/\r$/u, "");
    const code = FENCE.exec(line);
    if (fence) {
      if (code && code[1][0] === fence[0] && code[1].length >= fence.length && !code[2].trim()) fence = undefined;
      continue;
    }
    if (code && (code[1][0] === "~" || !code[2].includes("`"))) {
      fence = code[1];
      continue;
    }
    const marker = MARKER.exec(line);
    if (!marker) continue;
    const [, id, side] = marker;
    if (side === "start") {
      if (open) throw new Error(`Nested example:${id}:start inside example:${open.id}.`);
      if (blocks.has(id)) throw new Error(`Duplicate example:${id}:start.`);
      open = { id, index, cr: raw.endsWith("\r") ? "\r" : "" };
    } else {
      if (open?.id !== id) throw new Error(`Unmatched example:${id}:end.`);
      blocks.set(id, { start: open.index + 1, end: index, cr: open.cr });
      open = undefined;
    }
  }
  if (open) throw new Error(`Missing example:${open.id}:end.`);
  return blocks;
}

export function fenceExample(language, text) {
  let width = 3;
  for (const backticks of text.matchAll(/`+/gu)) width = Math.max(width, backticks[0].length + 1);
  const fence = "`".repeat(width);
  return `${fence}${language}\n${text}\n${fence}`;
}

/** Returns a new Markdown document and the IDs whose marked bodies differed. Does not write files. */
export function updateExampleBlocks(markdown, examples, { validateExisting } = {}) {
  const lines = markdown.split("\n");
  const blocks = exampleBlocks(lines);
  for (const id of examples.keys()) {
    if (!blocks.has(id)) throw new Error(`Missing markers for example:${id}.`);
  }
  const parts = [];
  const stale = [];
  let copied = 0;
  for (const [id, { start, end, cr }] of blocks) {
    const example = examples.get(id);
    if (!example) throw new Error(`Unknown example:${id}.`);
    const body = `\n${example}\n`.replaceAll("\n", `${cr}\n`) + cr;
    const existing = lines.slice(start, end).join("\n");
    validateExisting?.(id, existing);
    if (existing === body) continue;
    stale.push(id);
    parts.push(lines.slice(copied, start).join("\n"), body);
    copied = end;
  }
  if (!stale.length) return { text: markdown, stale };
  parts.push(lines.slice(copied).join("\n"));
  return { text: parts.join("\n"), stale };
}
