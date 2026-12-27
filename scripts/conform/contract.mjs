/**
 * What another engine has to reproduce of a recorded answer, and the differences that a person has judged.
 *
 * Both answers are compared in one form. It keeps the status, the targets and places, names and kinds, the listed uses
 * with how each was reached, complete or partial with its reasons, safe or unsafe with the edits and conflicts, and the
 * graph, modules, imports and exports. It drops `lineSpan` and other extra fields, a `via` that only repeats the name in
 * the answer, the separators of paths, wording and confidence, the reasons for an unsafe rename, and the order of lists:
 * files go by path, and uses by position.
 */
import fs from "node:fs";
import { digest } from "./format.mjs";

// Extra fields of definitions, graph nodes and builds, wording, and what stands against a rename beyond its edits.
const UNCOMPARED = new Set([
  "analysis",
  "complexity",
  "confidence",
  "docstring",
  "docstringsChecked",
  "lineSpan",
  "message",
  "nativeOutcome",
  "parseErrorRanges",
  "parser",
  "unsafeSites",
]);
const UNORDERED = new Set([
  "$map",
  "$set",
  "affectedFiles",
  "callerContextCalls",
  "conflicts",
  "edges",
  "edits",
  "exports",
  "imports",
  "locals",
  "modules",
  "reasons",
  "references",
  "unresolved",
]);
const BINDING = ["from", "kind", "local", "localNS", "imported", "resolved"];

const order = (left, right) => (left < right ? -1 : Number(left > right));
const pick = (value, keys) => Object.fromEntries(keys.filter((key) => key in value).map((key) => [key, value[key]]));

function placeOf(item) {
  const at = item?.location ?? item?.site ?? item;
  return [at?.$path ?? at?.file?.$path ?? "", at?.range?.start.index ?? 0];
}

function byPlace(left, right) {
  const [[file, offset], [otherFile, otherOffset]] = [placeOf(left), placeOf(right)];
  return order(file, otherFile) || offset - otherOffset || order(JSON.stringify(left), JSON.stringify(right));
}

/** What an object of a JSON answer keeps. */
function kept(value) {
  if ("$path" in value) return pick(value, ["$path", "prefix", "suffix"]);
  if ("localName" in value && "range" in value) return pick(value, ["file", "localName", "kind", "range"]);
  if ("from" in value && "kind" in value) return pick(value, BINDING);
  if ("id" in value && "name" in value && "kind" in value) return pick(value, ["id", "file", "name", "kind"]);
  const rest = Object.fromEntries(Object.entries(value).filter(([key]) => !UNCOMPARED.has(key)));
  if (rest.status === "not_found") delete rest.reason;
  const { via, definition } = rest;
  if (via && definition && !via.importedFrom && via.exportedName === definition.localName) delete rest.via;
  return rest;
}

function structured(value, key = "") {
  if (Array.isArray(value)) {
    const items = value.map((item) => structured(item, key));
    return UNORDERED.has(key) ? items.sort(byPlace) : items;
  }
  if (!value || typeof value !== "object") return value;
  // By name, so that a key does not tell two engines apart.
  const parts = Object.entries(kept(value)).sort(([name], [other]) => order(name, other));
  return Object.fromEntries(parts.map(([name, part]) => [name, structured(part, name)]));
}

/** JSON of a text answer, which writes characters outside ASCII as `\u{…}`. */
function parsed(json) {
  const escaped = /((?<!\\)(?:\\\\)*)\\u\{([0-9a-f]+)\}/gu;
  const literal = (_, slashes, hex) => slashes + String.fromCodePoint(Number.parseInt(hex, 16));
  return JSON.parse(json.replace(escaped, literal));
}

/** One line of a text answer, with its `via` and provenance as in the JSON form. */
function entry(line) {
  const viaAt = line.indexOf(" via={");
  const proofAt = line.lastIndexOf(" prov={");
  if (viaAt < 0 && proofAt < 0) return line;
  const head = line.slice(0, viaAt < 0 ? proofAt : viaAt);
  const token = (name, value) => (value ? ` ${name}=${JSON.stringify(structured(value))}` : "");
  const proof = proofAt < 0 ? undefined : parsed(line.slice(proofAt + 6));
  let via = viaAt < 0 ? undefined : parsed(line.slice(viaAt + 5, proofAt < 0 ? undefined : proofAt));
  const name = / ("(?:[^"\\]|\\.|\\u\{[0-9a-f]+\})*")$/u.exec(head)?.[1];
  if (via && name && !via.importedFrom && via.exportedName === parsed(name)) via = undefined;
  return head + token("via", via) + token("prov", proof);
}

/** A node of the graph by its kind. The other facts are extra fields. */
function graphRow(line) {
  const node = /^(.*?) facts=(\{.*\})(?: twins=[^}]*)?$/su.exec(line);
  return node ? `${node[1]} ${parsed(node[2]).kind}` : line;
}

const PLACE = /^(?:[a-z]+ )?(.+?):(\d+):(\d+)/u;

function byLine(left, right) {
  const [a, b] = [PLACE.exec(left), PLACE.exec(right)];
  const places = a && b ? order(a[1], b[1]) || a[2] - b[2] || a[3] - b[3] : 0;
  return places || order(left, right);
}

/** The references, the rename preview or the graph of a `site` question, each a list of lines. */
function lines(list) {
  const [first] = list;
  const coverage = /^(complete|partial) reasons=(\[.*\]) affected=(\[.*\])$/u.exec(first);
  if (coverage) {
    const [, state, reasons, affected] = coverage;
    const sorted = (json) => JSON.stringify(JSON.parse(json).sort());
    const head = `${state} reasons=${sorted(reasons)} affected=${sorted(affected)}`;
    return [head, ...list.slice(1).map(entry).sort(byLine)];
  }
  if (first.includes("\t")) return list.map(graphRow).sort(byLine);
  const head = /^(safe|unsafe) /u.test(first) ? [first] : [];
  const rest = list.slice(head.length).filter((line) => !line.startsWith("doubt "));
  return [...head, ...rest.sort(byLine)];
}

/** An answer in the form that is compared: a JSON value of a recorded question, or the text of a `site` question. */
export function compared(answer) {
  if (typeof answer === "string") return entry(answer);
  if (Array.isArray(answer) && typeof answer[0] === "string") return lines(answer);
  return structured(answer);
}

/** Names one difference, so that any change of either answer is a new one. */
export const caseKey = (at, question, expected, actual) =>
  `${at} ${question} ${digest(JSON.stringify([expected, actual])).slice(0, 16)}`;

/**
 * The accepted differences of a list: `{ causes: { <cause>: { reason, cases: { <suite>: [<key>] } } } }`.
 * @returns {Set<string>} `<suite> <key>`
 */
export function judged(file) {
  const { causes } = JSON.parse(fs.readFileSync(file, "utf8"));
  return new Set(
    Object.values(causes).flatMap(({ cases }) =>
      Object.entries(cases).flatMap(([suite, keys]) => keys.map((key) => `${suite} ${key}`)),
    ),
  );
}
