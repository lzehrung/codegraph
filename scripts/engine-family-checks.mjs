#!/usr/bin/env node
/**
 * Finds places in the shared part of the Rust engine that ask which language they read, and fails on a new one.
 *
 * Shared code asks a named question of `rules/mod.rs` instead, which every language family answers in a file of its own.
 * A file belongs to a family if a directory or the file has a name of the family as its first word: `facts/go/types.rs`,
 * `resolve/go_imports.rs`. All others are shared, apart from the lists of what exists and the tests. The kinds of nodes
 * that a grammar has are a language in disguise, so shared code that builds facts must not name them either.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENGINE = "packages/codegraph-native/src/engine";
const BASELINE = "scripts/engine-family-baseline.json";
/** Each names every language, family or kind of manifest once, so that no other file has to. */
const LANGUAGES = "facts/language.rs";
const LISTS = new Set([LANGUAGES, "rules/mod.rs", "tables/manifest.rs"]);
/** Languages that the engine does not read yet, and other names of those it does. */
const OTHER_NAMES =
  "astro cpp csharp ecmascript golang java javascript jsdoc jsx jvm kotlin php python ruby rust svelte swift typescript vue zig";
const SOURCE_FILE =
  /\.(?:astro|c|cc|cjs|cpp|cs|cts|go|h|hpp|java|jsx?|kts?|mjs|mts|php|py|rb|rs|svelte|swift|tsx?|vue|zig)\b/;

/** What a kind or a field of a node is called in every grammar: `type_identifier`. */
const NODE_KIND = /^"(?:[a-z]+(?:_[a-z]+)+|identifier|string)"$/;

/** The names, strings and marks of a Rust text, without comments and without what only tests compile. */
function tokensOf(text) {
  const pattern =
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|b?r(#*)"[\s\S]*?"\1|b?"(?:\\[\s\S]|[^"\\])*"|b?'(?:\\[^\n]+?|[^'\\\n])'|'?[A-Za-z_]\w*|\d\w*|\S/g;
  const tokens = [];
  let line = 1;
  let at = 0;
  for (const match of text.matchAll(pattern)) {
    line += text.slice(at, match.index).split("\n").length - 1;
    at = match.index;
    const [written] = match;
    if (!written.startsWith("//") && !written.startsWith("/*")) tokens.push({ text: written, line });
  }
  return withoutTests(tokens);
}

const TEST_MARK = ["#", "[", "cfg", "(", "test", ")", "]"];

function withoutTests(tokens) {
  const kept = [];
  for (let at = 0; at < tokens.length; at += 1) {
    if (!TEST_MARK.every((mark, index) => tokens[at + index]?.text === mark)) {
      kept.push(tokens[at]);
      continue;
    }
    // The marked item ends with its first block, or with a semicolon before one.
    let depth = 0;
    for (at += TEST_MARK.length; at < tokens.length; at += 1) {
      const { text } = tokens[at];
      if (text === "{") depth += 1;
      if (text === "}") depth -= 1;
      if (!depth && (text === "}" || text === ";")) break;
    }
  }
  return kept;
}

/** `GoModule` and `go_module` have the words `go` and `module`. */
function wordsOf(name) {
  return (name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) ?? []).map((word) => word.toLowerCase());
}

/** What the languages and families of the engine are called, by the list of them and by others. */
function familyNames(engine) {
  const text = fs.readFileSync(path.join(engine, LANGUAGES), "utf8");
  const names = new Set(OTHER_NAMES.split(" "));
  for (const [, variants] of text.matchAll(/enum (?:Language|Family) \{([^}]*)\}/g)) {
    for (const variant of variants.match(/\b[A-Z]\w*/g) ?? []) names.add(variant.toLowerCase());
  }
  for (const [, id] of text.matchAll(/"(\w+)" => Some/g)) names.add(id);
  return names;
}

function isOwned(file, names) {
  return file.split("/").some((part) => names.has(wordsOf(part)[0]));
}

/** Whether the token at a position tells languages apart. */
function isCheck(tokens, at, names, buildsFacts) {
  const { text } = tokens[at];
  const isString = /^b?r?#*"/.test(text);
  if (buildsFacts && NODE_KIND.test(text)) return true;
  if (!isString && !/^[A-Za-z_]/.test(text)) return false;
  // `mod go;` only says that the file exists.
  if (tokens[at - 1]?.text === "mod" && tokens[at + 1]?.text === ";") return false;
  const isVariant = /^[A-Z]/.test(text) && ["Family", "Language"].includes(tokens[at - 3]?.text);
  if (isVariant && tokens[at - 1].text === ":" && tokens[at - 2].text === ":") return true;
  // A sentence may speak of a language. A word in a string is an id, a file name or a kind of node.
  if (isString && text.includes(" ")) return false;
  if (isString && SOURCE_FILE.test(text)) return true;
  return names.has(text.toLowerCase()) || wordsOf(text).some((word) => names.has(word));
}

function walk(directory, prefix = "") {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const name = prefix + entry.name;
    if (entry.isDirectory()) return walk(path.join(directory, entry.name), `${name}/`);
    return entry.name.endsWith(".rs") ? [name] : [];
  });
}

/** The lines of shared files that hold a check. */
function findSites(root) {
  const engine = path.join(root, ENGINE);
  const names = familyNames(engine);
  const shared = walk(engine).filter((file) => {
    return !file.startsWith("tests/") && !LISTS.has(file) && !isOwned(file, names);
  });
  return shared.sort().flatMap((file) => {
    const text = fs.readFileSync(path.join(engine, file), "utf8");
    const tokens = tokensOf(text);
    const checks = tokens.filter((_, at) => isCheck(tokens, at, names, file.startsWith("facts/")));
    const lines = text.split(/\r?\n/);
    return [...new Set(checks.map(({ line }) => line))].map((line) => ({ file, line, code: lines[line - 1].trim() }));
  });
}

/** Equal lines of a file are one entry with a count, so that moved code keeps its entry. */
function grouped(sites) {
  const entries = new Map();
  for (const { file, line, code } of sites) {
    const key = `${file}\0${code}`;
    const entry = entries.get(key) ?? { file, code, count: 0, lines: [] };
    entry.count += 1;
    entry.lines.push(line);
    entries.set(key, entry);
  }
  return entries;
}

function readBaseline(file) {
  if (!fs.existsSync(file)) return undefined;
  const baseline = JSON.parse(fs.readFileSync(file, "utf8"));
  if (baseline.schemaVersion !== 1 || !Array.isArray(baseline.sites))
    throw new Error("Invalid engine family baseline.");
  return new Map(baseline.sites.map((site) => [`${site.file}\0${site.code}`, site]));
}

function compare(root, write) {
  const file = path.join(root, BASELINE);
  const current = grouped(findSites(root));
  const baseline = readBaseline(file);
  const isNew = ([key, entry]) => entry.count > (baseline?.get(key)?.count ?? 0);
  const added = baseline || !write ? [...current].filter(isNew).map(([, entry]) => entry) : [];
  if (added.length) {
    const shown = added.map((entry) => `${ENGINE}/${entry.file}:${entry.lines.join(",")}: ${entry.code}`);
    throw new Error(
      `Shared code of the Rust engine asks which language it reads:\n${shown.join("\n")}\n` +
        "Ask a question of rules/mod.rs that every family answers, or move the code to a file of the family.",
    );
  }
  if (write) {
    const sites = [...current.values()].map(({ file: name, code, count }) => ({ file: name, code, count }));
    fs.writeFileSync(file, `${JSON.stringify({ schemaVersion: 1, sites }, null, 2)}\n`);
    return console.log(`Wrote the engine family baseline: ${sites.length} entries.`);
  }
  const retired = [...(baseline ?? [])].filter(([key, entry]) => entry.count > (current.get(key)?.count ?? 0));
  if (retired.length) {
    const shown = retired.map(([, entry]) => `${entry.file}: ${entry.code}`);
    throw new Error(
      `Entries of the engine family baseline that are gone:\n${shown.join("\n")}\n` +
        "Run: node scripts/engine-family-checks.mjs --write-baseline",
    );
  }
  console.log(`The shared code of the Rust engine has no new family check (${current.size} known).`);
}

try {
  const args = process.argv.slice(2);
  const rootAt = args.indexOf("--root");
  const [root] =
    rootAt < 0
      ? [defaultRoot]
      : args
          .splice(rootAt, 2)
          .slice(1)
          .map((given) => path.resolve(given));
  const [mode, ...rest] = args;
  if (rest.length || !root || (mode && !["--check", "--write-baseline"].includes(mode))) {
    throw new Error("Usage: node scripts/engine-family-checks.mjs [--root <checkout>] [--check | --write-baseline]");
  }
  if (mode) compare(root, mode === "--write-baseline");
  else for (const { file, line, code } of findSites(root)) console.log(`${file}:${line}: ${code}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
