/** Helpers that shape real command output into short, deterministic documentation excerpts. */

export const ELLIPSIS = "...";

/** Marks where `excerpt` and `limit` left out part of a JSON value; `renderJson` prints it as a `// ...` comment. */
export const CUT = Symbol("cut");

const SAFE_ARGUMENT = /^[\w@%+=:,./-]+$/u;

function quoteArgument(argument) {
  if (SAFE_ARGUMENT.test(argument)) return argument;
  if (!/["$`\\!]/u.test(argument)) return `"${argument}"`;
  return `'${argument.replaceAll("'", "'\\''")}'`;
}

/** Shows a command the way a reader types it: the installed `codegraph` name and POSIX quoting. */
export function displayCommand(args) {
  return `codegraph ${args.map(quoteArgument).join(" ")}`;
}

/** One console transcript: each command on a `$` line followed by its output. */
export function transcript(...steps) {
  return steps.map(({ args, output }) => `$ ${displayCommand(args)}\n${output}`.trimEnd()).join("\n");
}

export function splitLines(text) {
  return text.replace(/\r\n?/gu, "\n").replace(/\n+$/u, "").split("\n");
}

/** Keeps the lines `keep` accepts. Every omitted run, including one at either end, becomes one `...` line. */
export function keepLines(text, keep) {
  const kept = [];
  let omitted = false;
  for (const [index, line] of splitLines(text).entries()) {
    if (keep(line, index)) {
      if (omitted) kept.push(ELLIPSIS);
      omitted = false;
      kept.push(line);
    } else {
      omitted = true;
    }
  }
  if (omitted) kept.push(ELLIPSIS);
  return kept.join("\n");
}

/** Keeps the first `count` lines and adds a `...` line when more follow. */
export function headLines(text, count) {
  const all = splitLines(text);
  return all.length > count ? [...all.slice(0, count), ELLIPSIS].join("\n") : all.join("\n");
}

/** Keeps the blank-line-separated blocks `keep` accepts, marking each omitted run with a `...` line. */
export function keepBlocks(text, keep) {
  const blocks = text.replace(/\r\n?/gu, "\n").replace(/\n+$/u, "").split("\n\n");
  const kept = [];
  let omitted = false;
  for (const [index, block] of blocks.entries()) {
    if (keep(block, index)) {
      if (omitted) kept.push(ELLIPSIS);
      omitted = false;
      kept.push(block);
    } else {
      omitted = true;
    }
  }
  if (omitted) kept.push(ELLIPSIS);
  return kept.join("\n\n");
}

/** Keeps the items `keep` accepts, with a `CUT` marker for each omitted run. */
export function keepItems(items, keep) {
  const kept = [];
  let omitted = false;
  for (const item of items) {
    if (keep(item)) {
      if (omitted) kept.push(CUT);
      omitted = false;
      kept.push(item);
    } else {
      omitted = true;
    }
  }
  if (omitted) kept.push(CUT);
  return kept;
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Keeps the parts of `value` that `shape` names, in the order of the real output. `true` keeps a value whole; an
 * object keeps the listed keys (and applies to each element of an array); every omitted run becomes a `CUT` marker.
 * A shape key must exist in the value unless it ends with `?`. Inside a key named in `quiet` (a repeated, bulky object
 * such as `range`), omitted keys leave no marker.
 * @param {unknown} value
 * @param {unknown} shape
 * @param {{ quiet?: string[] }} [options]
 */
export function excerpt(value, shape, { quiet = [] } = {}) {
  return pick(value, shape, new Set(quiet), false);
}

function pick(value, shape, quiet, silent) {
  if (shape === true) return value;
  if (Array.isArray(value)) return value.map((item) => (item === CUT ? item : pick(item, shape, quiet, silent)));
  if (!isRecord(value) || !isRecord(shape)) throw new Error("Excerpt shape does not match the value.");
  const keep = new Map();
  for (const [key, child] of Object.entries(shape)) {
    const optional = key.endsWith("?");
    const name = optional ? key.slice(0, -1) : key;
    if (!optional && !Object.hasOwn(value, name)) throw new Error(`Excerpt key ${name} is not in the value.`);
    keep.set(name, child);
  }
  const result = {};
  let cuts = 0;
  let omitted = false;
  for (const [key, child] of Object.entries(value)) {
    if (keep.has(key)) {
      omitted = false;
      result[key] = pick(child, keep.get(key), quiet, silent || quiet.has(key));
    } else if (!omitted && !silent) {
      omitted = true;
      result[`${CUT.description}${cuts++}`] = CUT;
    }
  }
  return result;
}

const WIDTH = 120;

function inlineJson(value) {
  if (value === CUT) return undefined;
  if (Array.isArray(value)) {
    const items = value.map(inlineJson);
    return items.includes(undefined) ? undefined : `[${items.join(", ")}]`;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value).map(([key, child]) => [key, child === CUT ? undefined : inlineJson(child)]);
    if (entries.some(([, child]) => child === undefined)) return undefined;
    return entries.length
      ? `{ ${entries.map(([key, child]) => `${JSON.stringify(key)}: ${child}`).join(", ")} }`
      : "{}";
  }
  return JSON.stringify(value);
}

function renderValue(value, level, prefix) {
  const pad = "  ".repeat(level + 1);
  const inline = inlineJson(value);
  const container = typeof value === "object" && value !== null;
  if (inline !== undefined && (!container || "  ".repeat(level).length + prefix.length + inline.length <= WIDTH)) {
    return inline;
  }
  const rows = Array.isArray(value)
    ? value.map((item) => [undefined, item])
    : Object.entries(value).map(([key, child]) => [JSON.stringify(key), child]);
  const lines = rows.map(([key, child], index) => {
    if (child === CUT) return `${pad}// ${ELLIPSIS}`;
    const more = rows.slice(index + 1).some(([, later]) => later !== CUT);
    const text = renderValue(child, level + 1, key === undefined ? "" : `${key}: `);
    return `${pad}${key === undefined ? "" : `${key}: `}${text}${more ? "," : ""}`;
  });
  const [open, close] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
  return `${open}\n${lines.join("\n")}\n${"  ".repeat(level)}${close}`;
}

/** Prints a JSON value with two-space indentation, short values on one line and `CUT` markers as `// ...` lines. */
export function renderJson(value) {
  return renderValue(value, 0, "");
}
