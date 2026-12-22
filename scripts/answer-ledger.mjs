import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  answerCacheKey,
  distIdentity,
  ledgerInputs,
  ledgerSnapshotRoots,
  snapshotNames,
  targetCache,
} from "./answer-ledger-lib.mjs";
import { classifyAnswerPair, collectOracleEvidence, queryFailed } from "./answer-ledger-classify.mjs";
import { probeBatch, SNAPSHOT_DECLARATION_ABSENT, TARGETS_PER_BATCH } from "./answer-ledger-worker.mjs";
import {
  evidenceCache,
  evidencePublication,
  identityKey,
  ledgerCacheProblem,
  LEDGER_FILES,
  matchesFiles,
  workerEvidence,
} from "./review-evidence-cache.mjs";

const source = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEFAULT_TIMEOUT_SECONDS = 30;

const USAGE = `Usage:
  npm run answers:ledger -- --base-dist DIR --head-dist DIR --out DIR --base-answers DIR --head-answers DIR [--corpus-dir DIR] [--sample N]
  npm run answers:ledger -- --base-dist DIR --head-dist DIR --out DIR --root DIR --targets FILE

  --cache-dir DIR   Reuse queries (default: OUT/cache, or REVIEW_CACHE_DIR/answer-ledger)
  --review-cache-dir DIR  Publish reports for verified review snapshots
  --jobs N          Maximum simultaneous child processes (default: 1)
  --timeout SECONDS Time limit per API query (default: 30)
  --targets FILE    JSON array of {file, line, column} positions; paths relative to --root, coordinates 1-based
`;

function integer(value, name, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new Error(`--${name} must be an integer from ${minimum} to ${maximum}.`);
  }
  return number;
}

function optionsFor(argv) {
  const keys = [
    "base-dist",
    "head-dist",
    "out",
    "base-answers",
    "head-answers",
    "corpus-dir",
    "root",
    "targets",
    "cache-dir",
    "review-cache-dir",
  ];
  const { values } = parseArgs({
    args: argv,
    options: {
      ...Object.fromEntries(keys.map((key) => [key, { type: "string" }])),
      sample: { type: "string", default: "0" },
      jobs: { type: "string", default: "1" },
      timeout: { type: "string", default: String(DEFAULT_TIMEOUT_SECONDS) },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return undefined;
  const [baseDist, headDist, out, baseAnswers, headAnswers, corpusDir, root, targets, cacheDir, reviewCacheDir] =
    keys.map((key) => {
      if (values[key] !== undefined && !values[key].trim()) throw new Error(`--${key} requires a path.`);
      return values[key] === undefined ? undefined : path.resolve(values[key]);
    });
  if (!baseDist || !headDist || !out) throw new Error("--base-dist, --head-dist and --out are required.");
  const sample = integer(values.sample, "sample", 0);
  const explicit = root || targets;
  if (explicit) {
    if (!root || !targets || baseAnswers || headAnswers || corpusDir || sample) {
      throw new Error("Use --root and --targets without snapshot options.");
    }
  } else if (!baseAnswers || !headAnswers) throw new Error("Use both --base-answers and --head-answers.");
  return {
    baseDist,
    headDist,
    out,
    baseAnswers,
    headAnswers,
    corpusDir,
    root,
    targets,
    sample,
    cacheDir: cacheDir ?? (reviewCacheDir ? path.join(reviewCacheDir, "answer-ledger") : path.join(out, "cache")),
    reviewCacheDir,
    jobs: integer(values.jobs, "jobs", 1),
    timeoutMs: 1000 * integer(values.timeout, "timeout", 1, 2_147_483),
  };
}

async function runJobs(jobs, limit, run) {
  let next = 0;
  let failure;
  async function lane() {
    while (!failure && next < jobs.length) {
      try {
        await run(jobs[next++]);
      } catch (error) {
        failure ??= error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, lane));
  if (failure) throw failure;
}

async function probeSide(entries, side, phase, build, options, cache, stats) {
  const pending = new Map();
  let count = 0;
  for (const entry of entries) {
    const key = build.id && answerCacheKey(build.id, entry.revision, entry.target, options.timeoutMs);
    const answers = (entry[side] ??= {});
    if (key) answers[phase] ??= cache.read(key);
    if (answers[phase]) {
      stats[side][phase].hits += 1;
      continue;
    }
    if (!pending.has(entry.project)) pending.set(entry.project, []);
    pending.get(entry.project).push({ key, target: entry.target, answers, revision: entry.revision });
    count += 1;
  }
  if (!count) return;
  console.log(`${side} ${phase}: probing ${count} targets`);
  const started = performance.now();
  let completed = 0;
  const width = phase === "solo" ? 1 : TARGETS_PER_BATCH;
  const jobs = [];
  const warmups = [];
  for (const [project, items] of pending) {
    const cacheDir = build.id ? path.join(options.cacheDir, "indexes", build.id, items[0].revision) : build.scratch;
    for (let start = 0; start < items.length; start += width) {
      const job = { settings: { dist: build.dist, project, cacheDir }, items: items.slice(start, start + width) };
      // Fill the stock project/graph disk cache before launching more batches for the same build and corpus.
      (phase === "batch" && start === 0 ? warmups : jobs).push(job);
    }
  }
  async function run({ settings, items }) {
    const byTarget = new Map(items.map((entry) => [entry.target, entry]));
    await probeBatch(settings, [...byTarget.keys()], options.timeoutMs, (target, answers) => {
      const entry = byTarget.get(target);
      entry.answers[phase] = answers;
      if (entry.key && !Object.values(answers).some(queryFailed)) cache.write(entry.key, answers);
      stats[side][phase].queried += 1;
      completed += 1;
      if (completed % 250 === 0 || completed === count) console.log(`${side} ${phase}: ${completed}/${count} targets`);
    });
  }
  await runJobs(warmups, options.jobs, run);
  await runJobs(jobs, options.jobs, run);
  console.log(`${side} ${phase} elapsed: ${((performance.now() - started) / 1000).toFixed(2)}s`);
}

function timedOut(answer) {
  return Object.values(answer).some(({ status }) => status === "timeout");
}

function exactLookupMiss(answer) {
  return answer.status === "not_found" && answer.reason === SNAPSHOT_DECLARATION_ABSENT;
}

async function replayAbsentDeclarations(entries, probe) {
  const positions = new Map();
  for (const entry of entries) {
    if (!entry.target.declaration) continue;
    const {
      target: { file, line, column },
      project,
      revision,
      base: { solo: before },
      head: { solo: after },
    } = entry;
    const beforeAbsent = exactLookupMiss(before.refs) || exactLookupMiss(before.rename);
    const afterAbsent = exactLookupMiss(after.refs) || exactLookupMiss(after.rename);
    const beforePresent = before.refs.status === "ok" || before.rename.status === "ok";
    const afterPresent = after.refs.status === "ok" || after.rename.status === "ok";
    if (!(beforeAbsent && afterPresent) && !(afterAbsent && beforePresent)) continue;

    const key = JSON.stringify([project.label, file, line, column]);
    let replay = positions.get(key);
    if (!replay) {
      replay = { target: { file, line, column }, project, revision };
      positions.set(key, replay);
    }
    entry.positionalReplay = replay;
  }
  if (positions.size) await probe([...positions.values()], "solo");
}

function summarize(rows, stats) {
  const counts = {
    equal: 0,
    differing: 0,
    rawDiffering: 0,
    unverified: 0,
    fix: 0,
    regression: 0,
    "conservative-loss": 0,
    unclear: 0,
  };
  const rules = {};
  const equivalences = {};
  const timeouts = { base: { batch: 0, solo: 0 }, head: { batch: 0, solo: 0 } };
  const failures = { base: {}, head: {} };
  for (const row of rows) {
    if (row.different || row.equivalence) counts.rawDiffering += 1;
    if (row.equivalence) equivalences[row.equivalence] = (equivalences[row.equivalence] ?? 0) + 1;
    if (row.different) counts.differing += 1;
    else if (row.classification) counts.unverified += 1;
    else counts.equal += 1;
    if (row.classification) {
      const { class: name, rule } = row.classification;
      counts[name] += 1;
      (rules[name] ??= {})[rule] = (rules[name][rule] ?? 0) + 1;
    }
    for (const side of Object.keys(timeouts)) {
      if (timedOut(row.batch[side])) timeouts[side].batch += 1;
      if (row.solo && timedOut(row[side])) timeouts[side].solo += 1;
      for (const [operation, answer] of Object.entries(row[side])) {
        if (!queryFailed(answer)) continue;
        const key = `${operation} ${answer.status}`;
        failures[side][key] = (failures[side][key] ?? 0) + 1;
      }
    }
  }
  return { targets: rows.length, counts, rules, equivalences, timeouts, failures, cache: stats };
}

function unclearReason(row) {
  const failed = [];
  for (const side of ["base", "head"]) {
    for (const [operation, answer] of Object.entries(row[side])) {
      if (queryFailed(answer)) failed.push(`${side} ${operation}: ${answer.reason ?? answer.status}`);
    }
  }
  const evidence = [row.oracle?.reason, ...failed].filter(Boolean);
  if (evidence.length) return evidence.join("; ");
  const rule = row.classification.rule;
  if (rule === "snapshot-change-not-reproduced") return "The live queries agree.";
  if (rule.startsWith("candidate-regression-")) return "The other build's site is not proven correct.";
  return "The available evidence does not prove which binding supplies the changed sites.";
}

function markdown(ledger) {
  const { counts, rules, equivalences, timeouts, failures, cache } = ledger.summary;
  const lines = [
    "# Answer ledger",
    "",
    `Targets: ${ledger.summary.targets}`,
    "",
    "| Outcome | Targets |",
    "| --- | ---: |",
  ];
  for (const [name, count] of Object.entries(counts)) lines.push(`| ${name} | ${count} |`);
  lines.push("", "| Class | Rule | Targets |", "| --- | --- | ---: |");
  for (const [name, byRule] of Object.entries(rules)) {
    for (const [rule, count] of Object.entries(byRule)) lines.push(`| ${name} | ${rule} | ${count} |`);
  }
  if (Object.keys(equivalences).length) {
    lines.push("", "| Equivalent answer with a recorded change | Targets |", "| --- | ---: |");
    for (const [rule, count] of Object.entries(equivalences)) lines.push(`| ${rule} | ${count} |`);
  }
  lines.push("", "| Build | Phase | Queried | Cached | Targets timed out |", "| --- | --- | ---: | ---: | ---: |");
  for (const side of ["base", "head"]) {
    for (const phase of ["batch", "solo"]) {
      const { queried, hits } = cache[side][phase];
      lines.push(`| ${side} | ${phase} | ${queried} | ${hits} | ${timeouts[side][phase]} |`);
    }
  }
  if (ledger.sharedBuild) lines.push("", "Base and head share one build; head reused base results.");
  if (Object.values(failures).some((byQuery) => Object.keys(byQuery).length)) {
    lines.push("", "| Build | Final query failure | Targets |", "| --- | --- | ---: |");
    for (const [side, byQuery] of Object.entries(failures)) {
      for (const [query, count] of Object.entries(byQuery)) lines.push(`| ${side} | ${query} | ${count} |`);
    }
  }
  if (counts.unclear) {
    const reasons = new Map();
    for (const row of ledger.targets) {
      if (row.classification?.class !== "unclear") continue;
      const reason = unclearReason(row).replaceAll("\n", " ").replaceAll("|", "\\|");
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
    lines.push("", "| Unclear reason | Targets |", "| --- | ---: |");
    for (const [reason, count] of reasons) lines.push(`| ${reason} | ${count} |`);
  }
  lines.push("", "## Regressions", "");
  if (!counts.regression) lines.push("None.");
  for (const row of ledger.targets) {
    if (row.classification?.class !== "regression") continue;
    lines.push("```json", JSON.stringify(row, null, 2), "```", "");
  }
  return `${lines.join("\n")}\n`;
}

async function reviewPublication(options) {
  if (!options.reviewCacheDir || options.root || options.sample || options.timeoutMs !== 1000 * DEFAULT_TIMEOUT_SECONDS)
    return undefined;
  const cache = evidenceCache(options.reviewCacheDir);
  const kind = options.corpusDir ? "pinned-answers" : "fixture-answers";
  return evidencePublication(options.reviewCacheDir, async () => {
    const names = snapshotNames(options.baseAnswers);
    const roots = ledgerSnapshotRoots(options.corpusDir, names);
    const expected = roots.map(({ name }) => `${name}.txt`).sort();
    const evidence = workerEvidence(source, options.corpusDir ? roots : undefined);
    const snapshots = {};
    for (const [side, directory, dist] of [
      ["base", options.baseAnswers, options.baseDist],
      ["head", options.headAnswers, options.headDist],
    ]) {
      const key = identityKey(await evidence.snapshot(kind, dist));
      if (!key) return null;
      const cached = await cache.readEntry(kind, key, expected);
      // A caller can supply arbitrary snapshot directories. Only a pair recorded by the producers
      // can publish a review report; the per-target cache still serves other ledger runs.
      if (cached.status !== "hit" || !(await matchesFiles(directory, cached.entry.files))) return null;
      snapshots[side] = key;
    }
    return evidence.ledger(kind, snapshots);
  });
}

async function replay(options, entries, base, head) {
  const sharedBuild = base === head || (base.id !== null && base.id === head.id);
  const caches = Object.fromEntries(
    ["batch", "solo"].map((phase) => [phase, targetCache(path.join(options.cacheDir, "targets", phase))]),
  );
  const stats = Object.fromEntries(
    ["base", "head"].map((side) => [side, { batch: { hits: 0, queried: 0 }, solo: { hits: 0, queried: 0 } }]),
  );
  async function probe(entries, phase) {
    await probeSide(entries, "base", phase, base, options, caches[phase], stats);
    if (!sharedBuild) await probeSide(entries, "head", phase, head, options, caches[phase], stats);
    else for (const entry of entries) entry.head = entry.base;
  }
  await probe(entries, "batch");
  const needsSolo = [];
  for (const entry of entries) {
    const { base, head } = entry;
    entry.solo =
      entry.selection === "changed" ||
      timedOut(base.batch) ||
      timedOut(head.batch) ||
      !isDeepStrictEqual(base.batch, head.batch);
    if (entry.solo) needsSolo.push(entry);
  }
  await probe(needsSolo, "solo");
  await replayAbsentDeclarations(needsSolo, probe);
  const rows = entries.map(({ project, revision, target, selection, solo, base, head, positionalReplay }) => {
    const a = positionalReplay?.base.solo ?? (solo ? base.solo : base.batch);
    const b = positionalReplay?.head.solo ?? (solo ? head.solo : head.batch);
    return {
      project,
      revision,
      target,
      selection,
      solo,
      different: Boolean(positionalReplay) || !isDeepStrictEqual(a, b),
      base: a,
      head: b,
      batch: { base: base.batch, head: head.batch },
      ...(positionalReplay ? { exactDeclaration: { base: base.solo, head: head.solo } } : {}),
    };
  });
  collectOracleEvidence(rows);
  for (const row of rows) {
    const verdict = classifyAnswerPair(row.base, row.head, row.oracle, {
      target: row.target,
      positionalReplay: Boolean(row.exactDeclaration),
    });
    if (verdict?.equivalence) {
      row.equivalence = verdict.equivalence;
      row.different = false;
      continue;
    }
    row.classification = verdict;
    if (!row.classification && row.selection === "changed") {
      row.classification = { class: "unclear", rule: "snapshot-change-not-reproduced" };
    }
  }
  const summary = summarize(rows, stats);
  const targets = rows.map(({ project, batch, ...row }) => ({
    ...row,
    project: project.label,
    ...(row.solo ? { batch } : {}),
  }));
  return { schemaVersion: 1, builds: { base: base.id, head: head.id }, sharedBuild, summary, targets };
}

async function run(options, fixtureRoots) {
  const started = performance.now();
  const entries = ledgerInputs(options, fixtureRoots);
  const base = { dist: options.baseDist, id: await distIdentity(options.baseDist) };
  const head =
    options.headDist === options.baseDist ? base : { dist: options.headDist, id: await distIdentity(options.headDist) };
  const publish = await reviewPublication(options);
  const scratch = base.id && head.id ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), "cg-ledger-"));
  if (!base.id) base.scratch = path.join(scratch, "base");
  if (!head.id && head !== base) head.scratch = path.join(scratch, "head");
  let ledger;
  try {
    ledger = await replay(options, entries, base, head);
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
  fs.mkdirSync(options.out, { recursive: true });
  fs.writeFileSync(path.join(options.out, "ledger.json"), `${JSON.stringify(ledger)}\n`);
  fs.writeFileSync(path.join(options.out, "summary.md"), markdown(ledger));
  if (publish && !ledgerCacheProblem(ledger)) await publish(options.out, LEDGER_FILES);
  const { summary } = ledger;
  console.log(
    `${summary.targets} targets; ${summary.counts.differing} differences (${summary.counts.fix} fix, ${summary.counts.regression} regression, ${summary.counts["conservative-loss"]} conservative-loss, ${summary.counts.unclear} unclear). Elapsed: ${((performance.now() - started) / 1000).toFixed(2)}s.`,
  );
  return ledger;
}

/** Runs the ledger with its normal roots or with caller-supplied copies of fixture projects. */
export async function runAnswerLedger(argv, fixtureRoots) {
  const options = optionsFor(argv);
  if (!options) {
    console.log(USAGE.trimEnd());
    return;
  }
  return run(options, fixtureRoots);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    await runAnswerLedger(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
