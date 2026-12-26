import fs from "node:fs";
import path from "node:path";
import { requireRegularInput, textDigest } from "../shared/projects.mjs";

export const ORACLE_FILE = ".codegraph-go-truth.go";
export const ANSWER_LIMIT = 16 * 1024 * 1024;
export const SKIPPED_ROOT = new Set([".git", "target", ".codegraph"]);
export const CHECK_TAG = "codegraph_rename_checks";
const ROLES = new Set([
  "def",
  "use",
  "embedded",
  "selector",
  "qualified",
  "key",
  "switch",
  "label-def",
  "label-use",
  "blank",
  "dot-import",
  "package-clause",
]);
const NEGATIVES = new Set(["builtin", "external-field", "external-package", "package-clause", "blank", "nonbinding"]);
const SELF = new Set(["def", "switch", "label-def"]);

export function sourceFiles(root) {
  const files = new Set();
  function walk(directory, prefix) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!prefix && SKIPPED_ROOT.has(entry.name)) continue;
      if (!prefix && entry.name === ORACLE_FILE) throw new Error("Tree contains the reserved oracle filename.");
      const relative = prefix + entry.name;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file, `${relative}/`);
      else {
        requireRegularInput(file);
        if (relative.endsWith(".go")) files.add(relative);
      }
    }
  }
  walk(root, "");
  return files;
}

function requireAnswer(condition, part) {
  if (!condition) throw new Error(`Invalid Go answer document: ${part}.`);
}

function shape(value, required, optional = []) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (!required.every((key) => Object.hasOwn(value, key))) return false;
  return Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

function isList(value, predicate) {
  return Array.isArray(value) && value.every(predicate);
}

function samePosition(left, right) {
  return left[0] === right[0] && left[1] === right[1] && left[2] === right[2];
}

export function readAnswer(text, files, variant) {
  if (textDigest(text) !== variant.answerSha256)
    throw new Error(`Answers for ${variant.file} do not match the manifest.`);
  return parseAnswer(text, files, variant.tags ? variant.tags.split(",") : []);
}

// The same sealed collector also accepts a batch of edits. Unlike stored
// answers its response contains only names and verdicts, no host paths.
function checkedViews(document) {
  const candidate = (choices) =>
    shape(choices, [], ["same", "between", "capture", "sibling", "star"]) &&
    Object.values(choices).every((name) => typeof name === "string" && /^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(name));
  const verdict = (result) =>
    shape(result, ["verdict"], ["why", "message"]) &&
    ["equivalent", "falseSafe", "unknown"].includes(result.verdict) &&
    (result.verdict === "equivalent" || typeof result.why === "string") &&
    (result.message === undefined || typeof result.message === "string");
  for (const view of document) {
    const names = shape(view, ["candidates"]) && isList(view.candidates, candidate);
    const answers = shape(view, ["results"]) && isList(view.results, (row) => isList(row, verdict));
    requireAnswer(names || answers, "rename check");
  }
  return document;
}

export function parseAnswer(text, inputFiles, tags) {
  if (Buffer.byteLength(text) > ANSWER_LIMIT) throw new Error("Go answer data exceeded its size limit.");
  const data = JSON.parse(text);
  if (tags.length === 1 && tags[0] === CHECK_TAG && Array.isArray(data)) return checkedViews(data);
  requireAnswer(shape(data, ["version", "go", "platform", "tags", "files", "production", "tests"]), "envelope");
  requireAnswer(data.version === 1, "schema version");
  requireAnswer(typeof data.go === "string" && /^go\d+\.\d+\.\d+$/.test(data.go), "Go version");
  requireAnswer(data.platform === "linux/amd64", "platform");
  requireAnswer(isList(data.tags, (tag, i) => tag === tags[i]) && data.tags.length === tags.length, "build tags");
  requireAnswer(Array.isArray(data.files), "file table");
  for (const [i, file] of data.files.entries()) {
    requireAnswer(typeof file === "string" && !file.includes("\\") && !file.includes(":"), "file path");
    requireAnswer(!file.split("/").some((part) => part === "" || part === "." || part === ".."), "file path");
    for (let j = 0; j < file.length; j++) requireAnswer(file.charCodeAt(j) >= 32, "file path");
    if (i) requireAnswer(Buffer.compare(Buffer.from(data.files[i - 1]), Buffer.from(file)) < 0, "file order");
    requireAnswer(inputFiles.has(file), "path not in the input tree");
  }
  const fileIndex = (i) => Number.isSafeInteger(i) && i >= 0 && i < data.files.length;
  const positive = (n) => Number.isSafeInteger(n) && n > 0;
  const position = (p) => Array.isArray(p) && p.length === 3 && fileIndex(p[0]) && positive(p[1]) && positive(p[2]);
  const pair = (p) => Array.isArray(p) && p.length === 2 && p.every(position);
  function checkView(view) {
    requireAnswer(shape(view, ["files", "sites", "imports", "switches", "implements", "problems"]), "view");
    requireAnswer(
      isList(view.files, (i, n) => fileIndex(i) && (!n || view.files[n - 1] < i)),
      "view files",
    );
    const active = new Set(view.files);
    const owned = (p) => position(p) && active.has(p[0]);
    requireAnswer(isList(view.imports, owned), "implicit imports");
    requireAnswer(
      isList(view.switches, (p) => pair(p) && p.every(owned)),
      "type switch cases",
    );
    requireAnswer(Array.isArray(view.sites), "identifier sites");
    for (const row of view.sites) {
      const hasTarget = Object.hasOwn(row ?? {}, "t");
      const hasReason = Object.hasOwn(row ?? {}, "x");
      requireAnswer(shape(row, ["p", "n", "r"], ["t", "x", "s"]), "identifier shape");
      requireAnswer(owned(row.p), "identifier position");
      requireAnswer(
        typeof row.n === "string" && /^(?:[\p{L}_][\p{L}\p{Nd}_]*|\.)$/u.test(row.n),
        "identifier spelling",
      );
      requireAnswer(ROLES.has(row.r) && hasTarget !== hasReason, "identifier role and result");
      requireAnswer(hasTarget ? position(row.t) : NEGATIVES.has(row.x), "identifier result");
      if (SELF.has(row.r)) requireAnswer(hasTarget && samePosition(row.p, row.t), "declaration target");
      if (row.r === "selector") {
        const s = row.s;
        requireAnswer(shape(s, ["kind", "index", "embedded", "indirect"]), "selector shape");
        requireAnswer(["field", "method-value", "method-expression"].includes(s.kind), "selector kind");
        requireAnswer(isList(s.index, (n) => Number.isSafeInteger(n) && n >= 0) && s.index.length, "selector indices");
        requireAnswer(
          isList(s.embedded, (p) => p === null || position(p)),
          "embedding path",
        );
        requireAnswer(s.embedded.length + 1 === s.index.length && typeof s.indirect === "boolean", "selector path");
      } else requireAnswer(!Object.hasOwn(row, "s"), "unexpected selector");
    }
    requireAnswer(Array.isArray(view.implements), "interface implementations");
    for (const row of view.implements) {
      requireAnswer(shape(row, ["concrete", "interface", "mode", "methods"]), "interface implementation shape");
      requireAnswer(position(row.concrete) && position(row.interface), "implementation positions");
      requireAnswer(
        ["value", "pointer", "both"].includes(row.mode) && isList(row.methods, pair),
        "implementation methods",
      );
    }
    requireAnswer(Array.isArray(view.problems), "package exclusions");
    for (const row of view.problems) {
      requireAnswer(shape(row, ["files", "stage"]) && isList(row.files, fileIndex), "exclusion files");
      requireAnswer(["list", "parse", "type"].includes(row.stage), "exclusion stage");
    }
  }
  checkView(data.production);
  if (data.tests !== null) checkView(data.tests);
  return data;
}
