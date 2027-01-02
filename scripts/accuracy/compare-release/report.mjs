import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { compareText } from "./capture.mjs";

const asText = (answer) => (answer === undefined ? "(none)" : JSON.stringify(answer));
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const KIND_SURFACES = new Set([
  "refs",
  "rename",
  "implementations",
  "callers",
  "callees",
  "symbols",
  "symbolList",
  "outline",
  "graph.node",
]);

function outcome(surface, before, after, kindChanged) {
  if (surface === "rename" && before?.safe === false && after?.safe) return ["changed", "unsafe -> safe"];
  if (before === undefined) return ["gained", "new answer"];
  if (after === undefined) return ["lost", "answer no longer returned"];
  if (surface === "goto" || surface === "refs") {
    if (before.status === "ok" && after.status !== "ok")
      return ["lost", `${surface} no longer resolves: ${after.reason}`];
    if (before.status !== "ok" && after.status === "ok") return ["gained", `${surface} now resolves`];
  }
  if (surface === "goto" && before.status === "not_found" && after.status === "not_found") {
    return ["changed", "goto miss explanation changed"];
  }
  if (surface === "goto" && before.status === "ok" && after.status === "ok") {
    const [file, line, column] = before.definition;
    const [newFile, newLine, newColumn] = after.definition;
    if (file !== newFile || line !== newLine || column !== newColumn) return ["changed", "definition moved"];
    if (before.confidence !== after.confidence) return ["changed", "goto confidence changed"];
    return ["changed", "definition name or kind changed"];
  }
  if (surface === "refs" && before.status === "ok" && after.status === "ok") {
    const current = new Set(after.sites.map(asText));
    const removed = before.sites.some((site) => !current.has(asText(site)));
    if (removed && after.coverage === "complete") return ["lost", "reference sites lost while list claims complete"];
    if (removed) return ["lost", "reference sites lost"];
    if (before.coverage !== after.coverage)
      return ["changed", `reference coverage ${before.coverage} -> ${after.coverage}`];
    if (before.sites.length !== after.sites.length) return ["changed", "reference sites added"];
  }
  return ["changed", kindChanged ? "declaration kind changed" : "answer changed"];
}

const rowsOf = (result) => [
  result.goto.map(([at, answer]) => ["goto", at, answer]),
  result.refs.map(([at, answer]) => ["refs", at, answer]),
  result.queries,
  result.outputs,
];

function answerMap(rows) {
  const answers = new Map();
  for (const [surface, at, answer] of rows) {
    const key = JSON.stringify([surface, at]);
    const existing = answers.get(key);
    if (existing) existing.push(answer);
    else answers.set(key, [answer]);
  }
  return answers;
}

function coalesce(items) {
  if (!items) return undefined;
  if (items.length === 1) return items[0];
  return items.sort((a, b) => compareText(asText(a), asText(b)));
}

// Pair reclassified declarations only if there is exactly one unmatched answer on either side.
function unpairedKinds(left, right) {
  const groups = new Map();
  for (const key of left.keys()) {
    if (right.has(key)) continue;
    const [surface, at] = JSON.parse(key);
    if (!KIND_SURFACES.has(surface)) continue;
    const identity = JSON.stringify([surface, at.slice(0, 4)]);
    groups.set(identity, groups.has(identity) ? null : key);
  }
  return groups;
}

export function compareAnswers(phase, before, after, counts, differences) {
  // Compare one surface at a time: the full set of answer keys can be very large.
  const a = rowsOf(before);
  const b = rowsOf(after);
  for (let index = 0; index < a.length; index++) {
    const left = answerMap(a[index]);
    const right = answerMap(b[index]);
    const fromKinds = unpairedKinds(left, right);
    const toKinds = unpairedKinds(right, left);
    for (const [identity, oldKey] of fromKinds) {
      const newKey = toKinds.get(identity);
      if (!oldKey || !newKey) continue;
      visit(oldKey, newKey);
      left.delete(oldKey);
      right.delete(newKey);
    }
    for (const key of left.keys()) visit(key, key);
    for (const key of right.keys()) if (!left.has(key)) visit(key, key);
    function visit(oldKey, newKey) {
      const old = coalesce(left.get(oldKey));
      const now = coalesce(right.get(newKey));
      const kindChanged = oldKey !== newKey;
      if (!kindChanged && asText(old) === asText(now)) {
        counts.same++;
        return;
      }
      const [surface, place] = JSON.parse(newKey);
      const [state, cause] = outcome(surface, old, now, kindChanged);
      counts[state]++;
      differences.push({
        phase,
        surface,
        place,
        state,
        cause,
        ...(kindChanged ? { previousPlace: JSON.parse(oldKey)[1] } : {}),
        before: old ?? null,
        after: now ?? null,
      });
    }
  }
}

export function addIssues(before, after, engines, report, phase = "agreement") {
  const identity = ([place, cause]) => JSON.stringify([cause, ...place.slice(0, 3)]);
  const known = new Map(before.agreement.map((issue) => [identity(issue), issue[2]]));
  for (const issue of after.agreement) {
    const [place, cause, answer] = issue;
    const previous = known.get(identity(issue));
    const entries = previous ? report.alsoInOld : report.differences;
    entries.push({
      phase,
      surface: "goto/refs",
      place,
      cause,
      state: "changed",
      before: previous ?? null,
      after: answer,
    });
  }
  for (const [family, entry] of Object.entries(engines)) {
    if (entry.fallback?.reason !== "addon-unavailable") continue;
    report.differences.push({
      phase,
      surface: "engine",
      place: [".", 1, 1, family],
      cause: "published engine addon unavailable",
      state: "changed",
      before: { engine: "rust" },
      after: entry,
    });
  }
}

export function annotateSources(root, differences) {
  const sources = new Map();
  for (const row of differences) {
    const [file, line] = row.place;
    if (!sources.has(file)) {
      const absolute = path.resolve(root, file);
      const relative = path.relative(root, absolute);
      const contained =
        relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
      const stat = contained ? fs.lstatSync(absolute, { throwIfNoEntry: false }) : undefined;
      sources.set(file, stat?.isFile() ? fs.readFileSync(absolute, "utf8").split(/\r?\n/) : []);
    }
    row.source = sources.get(file)[line - 1] ?? "";
  }
}

function riskOf({ cause, state }) {
  if (cause === "unsafe -> safe") return 0;
  if (cause === "reference sites lost while list claims complete" || cause === "goto use missing from complete list")
    return 1;
  if (cause === "definition moved") return 2;
  if (state === "lost") return 3;
  if (state === "gained") return 5;
  return 4;
}

export function compareGroups(a, b) {
  return (
    a.risk - b.risk ||
    b.unreviewed - a.unreviewed ||
    b.count - a.count ||
    compareText(a.project, b.project) ||
    compareText(a.surface, b.surface)
  );
}

function examplesOf(rows, open) {
  const pool = open.length >= 3 ? open : rows;
  const examples = [];
  const count = Math.min(3, pool.length);
  for (let index = 0; index < count; index++) {
    examples.push(pool[Math.floor((index * pool.length) / count)]);
  }
  if (open.length && !examples.includes(open[0])) examples[0] = open[0];
  return examples;
}

// The label on an import edge is the imported name. Compare every spelling separately,
// but review losses, gains and changes by edge kind, not one group per imported name.
function importEdge(edge) {
  return /::import(?::[^:]+)?$/.test(edge.from);
}

function importEdges(answer) {
  if (answer === null) return true;
  return Array.isArray(answer) ? answer.every(importEdge) : importEdge(answer);
}

export function groupDifferences(report, reviews) {
  const byCause = Map.groupBy(report.differences, ({ phase, surface, cause, before, after }) => {
    const imports = surface.startsWith("graph.edge.") && importEdges(before) && importEdges(after);
    return JSON.stringify([phase, imports ? "graph.edge.import" : surface, cause]);
  });
  const groups = [...byCause].map(([key, rows]) => {
    const [phase, surface, cause] = JSON.parse(key);
    const group = { project: report.project, phase, surface, cause, risk: riskOf(rows[0]), count: rows.length };
    const fingerprints = rows.map(({ place, before, after, previousPlace }) =>
      digest(previousPlace ? [place, before, after, previousPlace] : [place, before, after]),
    );
    const groupDigest = digest(fingerprints.toSorted());
    const open = [];
    for (const [index, row] of rows.entries()) {
      row.digest = fingerprints[index];
      const matched = reviews.filter(
        (entry) =>
          entry.project === group.project &&
          entry.phase === phase &&
          entry.surface === surface &&
          entry.cause === cause &&
          (entry.place
            ? entry.place === row.place.join(":") && entry.digest === row.digest
            : entry.digest === groupDigest),
      );
      for (const entry of matched) entry.used = true;
      if (matched.length) row.reason = matched[0].reason;
      else if (row.state !== "gained" || (phase !== "before" && phase !== "after")) open.push(row);
    }
    return { ...group, unreviewed: open.length, digest: groupDigest, examples: examplesOf(rows, open) };
  });
  return groups.sort(compareGroups);
}

function siteSummary(from, to) {
  const other = new Set(to.map(asText));
  const changed = from.filter((site) => !other.has(asText(site)));
  const shown = changed.slice(0, 3).map(([file, line, column]) => `${file}:${line}:${column}`);
  if (!shown.length) return "(none)";
  if (changed.length > shown.length) shown.push(`and ${changed.length - shown.length} more`);
  return shown.join(", ");
}

function short(value) {
  const text = asText(value ?? undefined);
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

export function printGroup({ project, phase, surface, cause, count, unreviewed, digest: key, examples }) {
  console.log(`${project} ${phase} ${surface}: ${cause} (${count}, ${unreviewed} unreviewed; ${key})`);
  for (const example of examples) {
    const [file, line, column] = example.place;
    console.log(`  ${file}:${line}:${column} | ${example.source.trim().slice(0, 160)}`);
    if (example.previousPlace) {
      console.log(`    kind: ${example.previousPlace.at(-1)} -> ${example.place.at(-1)}`);
    }
    const before = example.before;
    const after = example.after;
    if (surface === "refs" && (before?.sites || after?.sites)) {
      const oldSites = before?.sites ?? [];
      const newSites = after?.sites ?? [];
      console.log(
        `    old: ${before?.coverage ?? before?.reason ?? "(none)"} (${oldSites.length} sites)` +
          ` | new: ${after?.coverage ?? after?.reason ?? "(none)"} (${newSites.length} sites)`,
      );
      console.log(`    lost: ${siteSummary(oldSites, newSites)} | gained: ${siteSummary(newSites, oldSites)}`);
    } else {
      console.log(`    old: ${short(before)} | new: ${short(after)}`);
    }
  }
}
