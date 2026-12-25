import { createHash } from "node:crypto";
import path from "node:path";

export const version = 1;
export const coordinates = "1-based line and UTF-16 column; 0-based UTF-16 index; exclusive end";
export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

export class Ineligible extends Error {}

export function relative(root, file) {
  const name = path.relative(root, file).split(path.sep).join("/") || ".";
  if (name === ".." || name.startsWith("../") || path.isAbsolute(name)) throw new Ineligible("outside fixture");
  return name;
}

export function resolveFile(root, name) {
  if (name === ".") return root;
  const segments = name.split("/");
  if (/[\\:\0]/u.test(name) || segments.some((s) => !s || s === ".." || s === "." || /[. ]$/u.test(s))) {
    throw new Error(`invalid fixture path: ${name}`);
  }
  return path.join(root, ...segments);
}

// A specifier, source line, snippet or local name is not a path. Even a backslash next to a quote matters.
const paths =
  /^(root|projectRoot|globRoot|gitignoreRoot|path|file|files|allFiles|additionalFiles|affectedFiles|changedFiles|uncheckedFiles|resolved|importedFrom|fromModule|jvmPackageFiles|pythonAmbiguousFiles|resolutionHints|readFiles|absentFiles|replaceFiles|nodes|selected|cacheDir|cacheLocation|projectFile)$/u;
const handles = /^(handle|existingHandle|id|symbolId|enclosingId|representative|alternate|from|to|nodes)$/u;
function pathValue(root, file) {
  const name = relative(root, file);
  // findReferences orders different files by their actual spellings. A caller-supplied definition
  // can use the native separator even when its indexed counterpart uses forward slashes.
  if (file.includes("\\")) return { $path: name, separator: "\\" };
  return { $path: name };
}

function encodeString(root, value, key) {
  if (key === "key" && path.isAbsolute(value)) {
    const split = value.indexOf("\0");
    if (split >= 0) return { ...pathValue(root, value.slice(0, split)), suffix: value.slice(split) };
  }
  if (handles.test(key)) {
    const prefix = value.startsWith("symbol:") ? "symbol:" : "";
    const body = value.slice(prefix.length);
    if (path.isAbsolute(body)) {
      const split = body.indexOf("::");
      if (split >= 0) return { ...pathValue(root, body.slice(0, split)), prefix, suffix: body.slice(split) };
      if (key === "from" || key === "to") return pathValue(root, body);
    }
  }
  if (paths.test(key) && path.isAbsolute(value)) return pathValue(root, value);
  if (key === "message" || key === "reason") {
    for (const spelling of [root, root.replaceAll("\\", "/")]) {
      if (value.includes(spelling)) return { $diagnostic: value.split(spelling) };
    }
  }
  return value;
}

export function encode(root, value, key = "") {
  if (typeof value === "string") return encodeString(root, value, key);
  if (value === undefined) return { $undefined: true };
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object") throw new Ineligible(`nonportable ${typeof value} argument`);
  if (Array.isArray(value)) return value.map((item) => encode(root, item, key));
  if (value instanceof Set) return { $set: Array.from(value, (item) => encode(root, item, key)) };
  if (value instanceof Map) return { $map: Array.from(value, ([k, v]) => [encode(root, k, key), encode(root, v)]) };
  if (value instanceof Error) {
    return encode(root, { name: value.name, class: value.constructor.name, code: value.code, message: value.message });
  }
  if (Object.getPrototypeOf(value) && Object.getPrototypeOf(value) !== Object.prototype)
    throw new Ineligible("opaque object");
  const out = Object.create(null);
  for (const [k, v] of Object.entries(value)) {
    if (k.startsWith("$")) throw new Ineligible("reserved wire field");
    // An import's `from` is the literal specifier, even if it starts with a slash.
    const literalFrom = k === "from" && !Object.hasOwn(value, "to");
    out[k] = encode(root, v, literalFrom ? "" : k);
  }
  return out;
}

export function decode(root, value) {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => decode(root, v));
  if (Object.hasOwn(value, "$undefined")) return undefined;
  if (Object.hasOwn(value, "$path")) {
    const file = resolveFile(root, value.$path)
      .split(path.sep)
      .join(value.separator ?? "/");
    return (value.prefix ?? "") + file + (value.suffix ?? "");
  }
  if (value.$diagnostic) return value.$diagnostic.join(root);
  if (value.$set) return new Set(value.$set.map((v) => decode(root, v)));
  if (value.$map) return new Map(value.$map.map(([k, v]) => [decode(root, k), decode(root, v)]));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decode(root, v)]));
}

function advisory(parent, key) {
  if (key === "message" || key === "confidence") return true;
  if (key === "label" && parent.mode === "semantic") return true;
  return key === "reason" && (parent.status === "not_found" || "confidence" in parent || "state" in parent);
}

/** Ordered arrays, map entries and site lists stay ordered. Object key order is not evidence. */
export function compare(expected, actual) {
  const reports = [];
  const short = (v) => String(JSON.stringify(v)).slice(0, 160);
  function visit(left, right, at) {
    if (left === right) return;
    if (Array.isArray(left) && Array.isArray(right)) {
      if (left.length !== right.length) throw new Error(`${at}.length: expected ${left.length}, got ${right.length}`);
      for (let i = 0; i < left.length; i++) visit(left[i], right[i], `${at}[${i}]`);
      return;
    }
    const record = (v) => v && typeof v === "object" && !Array.isArray(v);
    if (record(left) && record(right)) {
      for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
        const next = `${at}.${key}`;
        if (advisory(left, key)) {
          if (JSON.stringify(left[key]) !== JSON.stringify(right[key]))
            reports.push({ at: next, expected: left[key], actual: right[key] });
        } else if (!Object.hasOwn(left, key) || !Object.hasOwn(right, key)) {
          throw new Error(`${next}: ${Object.hasOwn(left, key) ? "missing" : "unexpected"} field`);
        } else visit(left[key], right[key], next);
      }
      return;
    }
    throw new Error(`${at}: expected ${short(left)}, got ${short(right)}`);
  }
  visit(expected, actual, "answer");
  return reports;
}

export function expected(step) {
  if (!Object.hasOwn(step, "judged")) return step.observed;
  if (!step.judged?.reason?.trim() || !step.judged.answer)
    throw new Error("judgment requires a reason and a replacement answer");
  return step.judged.answer;
}

// Lock inputs separately: an adjudication must not be able to remove a difficult question or move it to another build.
export function contract(steps) {
  const inputs = steps.map(({ observed, judged, ...request }) => request);
  return { questions: steps.filter((s) => s.op === "ask").length, inputs: digest(JSON.stringify(inputs)) };
}

export function checkContract(entry) {
  const actual = contract(entry.steps);
  if (actual.questions !== entry.contract.questions) throw new Error(`${entry.id}: missing question or extra question`);
  if (actual.inputs !== entry.contract.inputs)
    throw new Error(`${entry.id}: fixture, generation or question input changed`);
}

export function project(index, kind) {
  if (kind === "modules") {
    return {
      modules: Array.from(index.byFile.values()),
      analysis: index.analysis,
      parser: index.buildReport?.backend?.parser,
    };
  }
  const unresolved = [];
  for (const module of index.byFile.values()) {
    for (const binding of module.imports) {
      if (!binding.resolved) unresolved.push({ file: module.file, binding });
    }
  }
  return { ...index.graph, unresolved };
}
