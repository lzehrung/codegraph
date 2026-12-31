import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { compareText } from "./capture.mjs";

const asText = (answer) => (answer === undefined ? "(none)" : JSON.stringify(answer));
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function outcome(surface, before, after) {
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
    const removed = before.sites.filter((site) => !current.has(asText(site)));
    if (removed.length && after.coverage === "complete")
      return ["lost", "reference sites lost while list claims complete"];
    if (removed.length) return ["lost", "reference sites lost"];
    if (before.coverage !== after.coverage)
      return ["changed", `reference coverage ${before.coverage} -> ${after.coverage}`];
    if (before.sites.length !== after.sites.length) return ["changed", "reference sites added"];
  }
  return ["changed", "answer changed"];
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

export function compareAnswers(phase, before, after, counts, differences) {
  // Compare one surface at a time: the full set of answer keys can be very large.
  const a = rowsOf(before);
  const b = rowsOf(after);
  for (let index = 0; index < a.length; index++) {
    const left = answerMap(a[index]);
    const right = answerMap(b[index]);
    for (const key of left.keys()) visit(key);
    for (const key of right.keys()) if (!left.has(key)) visit(key);
    function visit(key) {
      const old = coalesce(left.get(key));
      const now = coalesce(right.get(key));
      if (asText(old) === asText(now)) {
        counts.same++;
        return;
      }
      const [surface, place] = JSON.parse(key);
      const [state, cause] = outcome(surface, old, now);
      counts[state]++;
      differences.push({ phase, surface, place, state, cause, before: old ?? null, after: now ?? null });
    }
  }
}

export function addIssues(result, engines, differences) {
  for (const [place, cause, answer] of result.agreement) {
    differences.push({
      phase: "agreement",
      surface: "goto/refs",
      place,
      cause,
      state: "changed",
      before: null,
      after: answer,
    });
  }
  for (const [family, entry] of Object.entries(engines)) {
    if (entry.fallback?.reason !== "addon-unavailable") continue;
    differences.push({
      phase: "agreement",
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

export function groupDifferences(report, reviews) {
  const byCause = Map.groupBy(report.differences, ({ phase, surface, cause }) =>
    JSON.stringify([phase, surface, cause]),
  );
  return [...byCause].map(([key, rows]) => {
    const [phase, surface, cause] = JSON.parse(key);
    const group = { project: report.project, phase, surface, cause, count: rows.length, unreviewed: 0, digest: "" };
    const fingerprints = rows.map(({ place, before, after }) => digest([place, before, after]));
    group.digest = digest(fingerprints.toSorted());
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
            : entry.digest === group.digest),
      );
      for (const entry of matched) entry.used = true;
      if (matched.length) row.reason = matched[0].reason;
      else if (row.state !== "gained" || (phase !== "before" && phase !== "after")) group.unreviewed++;
    }
    group.example = rows.find((row) => !row.reason && row.state !== "gained") ?? rows[0];
    return group;
  });
}

export function printGroup({ project, phase, surface, cause, count, unreviewed, digest: key, example }) {
  const [file, line, column] = example.place;
  const short = (value) => {
    const text = asText(value);
    return text.length > 360 ? `${text.slice(0, 357)}...` : text;
  };
  console.log(`${project} ${phase} ${surface}: ${cause} (${count}, ${unreviewed} unreviewed; ${key})`);
  console.log(`  ${file}:${line}:${column} | ${example.source.trim().slice(0, 160)}`);
  console.log(`  old: ${short(example.before)}\n  new: ${short(example.after)}`);
}
