import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import {
  answerCacheKey,
  DEFAULT_MAX_TARGETS,
  distIdentity,
  ledgerInputs,
  ledgerSnapshotRoots,
  snapshotNames,
  targetCache,
  targetKey,
} from "./answer-ledger-lib.mjs";
import { boundLedgerRow } from "./answer-ledger-report.mjs";
import { classifyAnswerPair, collectOracleEvidence, queryFailed, queryInterrupted } from "./answer-ledger-classify.mjs";
import { probeBatch, SNAPSHOT_DECLARATION_ABSENT, TARGETS_PER_BATCH } from "./answer-ledger-worker.mjs";
import {
  digestText,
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
const MINUTE = 60_000;
const LOCK_TURN_MS = 5 * MINUTE;
const script = fileURLToPath(import.meta.url);
const CONFIRMATION_SAMPLE_SIZE = 40;
const SIDES = ["base", "head"];
const PHASES = ["batch", "secondBatch", "solo"];

const USAGE = `Usage:
  npm run answers:ledger -- --base-dist DIR --head-dist DIR --out DIR --base-answers DIR --head-answers DIR [--corpus-dir DIR] [--sample N]
  npm run answers:ledger -- --base-dist DIR --head-dist DIR --out DIR --root DIR --targets FILE

  --cache-dir DIR   Reuse queries (default: OUT/cache, or REVIEW_CACHE_DIR/answer-ledger)
  --review-cache-dir DIR  Publish reports for verified review snapshots
  --jobs N          Maximum simultaneous child processes (default: 1)
  --max-targets N   Changed targets to replay per project (default: ${DEFAULT_MAX_TARGETS}; 0 replays all)
  --heavy-lock FILE Take a shared machine-lock turn for each replay phase
  --timeout SECONDS Time limit per API query (default: 30)
  --solo-all        Confirm every changed or differing target in a fresh process instead of a second batch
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
    "heavy-lock",
  ];
  const { values } = parseArgs({
    args: argv,
    options: {
      ...Object.fromEntries(keys.map((key) => [key, { type: "string" }])),
      sample: { type: "string", default: "0" },
      "max-targets": { type: "string" },
      jobs: { type: "string", default: "1" },
      timeout: { type: "string", default: String(DEFAULT_TIMEOUT_SECONDS) },
      "solo-all": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return undefined;
  const [
    baseDist,
    headDist,
    out,
    baseAnswers,
    headAnswers,
    corpusDir,
    root,
    targets,
    cacheDir,
    reviewCacheDir,
    heavyLock,
  ] = keys.map((key) => {
    if (values[key] !== undefined && !values[key].trim()) throw new Error(`--${key} requires a path.`);
    return values[key] === undefined ? undefined : path.resolve(values[key]);
  });
  if (!baseDist || !headDist || !out) throw new Error("--base-dist, --head-dist and --out are required.");
  const sample = integer(values.sample, "sample", 0);
  const explicit = root || targets;
  if (explicit) {
    if (!root || !targets || baseAnswers || headAnswers || corpusDir || sample || values["max-targets"] !== undefined) {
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
    maxTargets: integer(values["max-targets"] ?? String(DEFAULT_MAX_TARGETS), "max-targets", 0),
    heavyLock,
    cacheDir: cacheDir ?? (reviewCacheDir ? path.join(reviewCacheDir, "answer-ledger") : path.join(out, "cache")),
    reviewCacheDir,
    soloAll: values["solo-all"],
    jobs: integer(values.jobs, "jobs", 1),
    timeoutMs: 1000 * integer(values.timeout, "timeout", 1, 2_147_483),
  };
}

async function runJobs(jobs, limit, run, start = 0, endTime = Infinity) {
  let next = start;
  let failure;
  async function lane() {
    while (!failure && next < jobs.length && (next === start || performance.now() < endTime)) {
      try {
        const index = next++;
        await run(jobs[index], index);
      } catch (error) {
        failure ??= error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length - start) }, lane));
  if (failure) throw failure;
}

async function probeTurn(planFile, resultFile, start) {
  const started = performance.now();
  const { jobs, limit, timeoutMs, operation } = JSON.parse(fs.readFileSync(planFile, "utf8"));
  const output = fs.openSync(resultFile, "w");
  let completed = 0;
  let remaining = 0;
  for (let i = start; i < jobs.length; i += 1) remaining += jobs[i].targets.length;
  const ticker = setInterval(
    () => console.log(`${operation}: ${completed}/${remaining} remaining targets probed this turn`),
    MINUTE,
  );
  try {
    await runJobs(
      jobs,
      limit,
      async ({ settings, targets }, index) => {
        const answers = [];
        await probeBatch(settings, targets, timeoutMs, (_target, answer) => {
          completed += 1;
          answers.push(answer);
        });
        fs.writeFileSync(output, `${JSON.stringify({ index, answers })}\n`);
      },
      start,
      started + LOCK_TURN_MS,
    );
  } finally {
    clearInterval(ticker);
    fs.closeSync(output);
  }
  console.log(
    `${operation}: completed ${completed} targets in ${((performance.now() - started) / 1000).toFixed(2)}s under the lock`,
  );
}

async function lockedJobs(jobs, options, operation, save) {
  if (!jobs.length) return;
  const [{ runHeavy }, { parseHeavyArgs }] = await Promise.all([
    import("./maintainer/heavy-lock.mjs"),
    import("./maintainer/merge-pr-lib.mjs"),
  ]);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cg-ledger-turn-"));
  try {
    const plan = path.join(scratch, "plan.json");
    const result = path.join(scratch, "result.jsonl");
    const { jobs: limit, timeoutMs, heavyLock, signal } = options;
    fs.writeFileSync(
      plan,
      JSON.stringify({
        jobs: jobs.map(({ settings, targets }) => ({ settings, targets })),
        limit,
        timeoutMs,
        operation,
      }),
    );
    for (let next = 0; next < jobs.length; ) {
      options.progress = `${operation}: ${next}/${jobs.length} batches collected`;
      // Do not use the general shared-job grace period to pass an exclusive waiter again.
      const code = await runHeavy(
        {
          ...parseHeavyArgs(["--lock", heavyLock, "--", "node", script, "--probe-turn", plan, result, String(next)]),
          patience: 0,
        },
        { signal },
      );
      if (code) throw new Error(`${operation}: replay turn exited with code ${code}.`);
      const results = createInterface({ input: fs.createReadStream(result), crlfDelay: Infinity });
      const start = next;
      for await (const line of results) {
        const { index, answers } = JSON.parse(line);
        const { batch, keys } = jobs[index];
        save(batch, keys, answers);
        next += 1;
      }
      if (next === start) throw new Error(`${operation}: replay turn ended without completing a batch.`);
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

function ranked(entries, seed) {
  return entries
    .map((entry) => ({ entry, rank: digestText(JSON.stringify([seed, entry.project.label, targetKey(entry.target)])) }))
    .sort((a, b) => (a.rank < b.rank ? -1 : Number(a.rank > b.rank)))
    .map(({ entry }) => entry);
}

async function probeSide(entries, side, phase, build, options, cache, stats, label) {
  const projects = new Map();
  for (const entry of entries) {
    if (entry[side]?.[phase]) continue;
    if (!projects.has(entry.project)) projects.set(entry.project, []);
    projects.get(entry.project).push(entry);
  }
  let count = 0;
  const jobs = [];
  const warmups = [];
  for (const [project, group] of projects) {
    let items = group;
    let width = phase === "solo" ? 1 : TARGETS_PER_BATCH;
    if (phase === "secondBatch" && group.length > 1) {
      items = ranked(group, "confirm-batch-v1");
      if (items[0] === group[0]) [items[0], items[1]] = [items[1], items[0]];
      // For smaller projects, change companions as well as order wherever possible.
      if (group.length > 2) width = Math.min(width, Math.ceil(group.length / 2));
    }
    const revision = group[0].revision;
    const cacheDir = build.id ? path.join(options.cacheDir, "indexes", build.id, revision) : build.scratch;
    let warmup = phase === "batch";
    for (let start = 0; start < items.length; start += width) {
      const batch = items.slice(start, start + width);
      const targets = batch.map(({ target }) => target);
      const context = phase === "solo" ? undefined : digestText(JSON.stringify(targets.map(targetKey)));
      const keys =
        build.id &&
        targets.map((target) => answerCacheKey(build.id, revision, target, options.timeoutMs, phase, context));
      const cached = keys && keys.map((key) => cache.read(key));
      if (cached && cached.every(Boolean)) {
        for (const [i, entry] of batch.entries()) (entry[side] ??= {})[phase] = cached[i];
        stats.hits += batch.length;
        continue;
      }
      // Skipping only the cached members would change the history of the other queries.
      const job = { settings: { dist: build.dist, project, cacheDir }, batch, targets, keys };
      (warmup ? warmups : jobs).push(job);
      warmup = false;
      count += batch.length;
    }
  }
  if (!count) return;
  const operation = `${label}${side} ${phase}`;
  console.log(`${operation}: probing ${count} targets`);
  const started = performance.now();
  let completed = 0;
  function save(batch, keys, answers) {
    // A timeout or crash restarts the worker mid-batch; do not cache that history as the planned batch.
    const cacheable = keys && !answers.some((answer) => Object.values(answer).some(queryInterrupted));
    for (const [i, entry] of batch.entries()) {
      const answer = answers[i];
      (entry[side] ??= {})[phase] = answer;
      if (cacheable) cache.write(keys[i], answer);
      stats.queried += 1;
      completed += 1;
      if (completed % 250 === 0 || completed === count) console.log(`${operation}: ${completed}/${count} targets`);
    }
  }
  async function run({ settings, batch, targets, keys }) {
    const answers = [];
    await probeBatch(settings, targets, options.timeoutMs, (_target, answer) => answers.push(answer));
    save(batch, keys, answers);
  }
  options.progress = () => `${operation}: ${completed}/${count} targets`;
  if (options.heavyLock) {
    await lockedJobs(warmups, options, operation, save);
    await lockedJobs(jobs, options, operation, save);
  } else {
    await runJobs(warmups, options.jobs, run);
    await runJobs(jobs, options.jobs, run);
  }
  console.log(`${operation} elapsed: ${((performance.now() - started) / 1000).toFixed(2)}s`);
}

function timedOut(answer) {
  return Object.values(answer).some(({ status }) => status === "timeout");
}

function finalAnswer(entry, side) {
  const { solo, secondBatch, batch } = entry[side];
  return solo ?? secondBatch ?? batch;
}

function needsConfirmation(entry, soloAll) {
  const { base, head, selection } = entry;
  if (selection === "changed" || !isDeepStrictEqual(base.batch, head.batch)) return true;
  if (soloAll) return timedOut(base.batch) || timedOut(head.batch);
  return Object.values(base.batch).some(queryFailed) || Object.values(head.batch).some(queryFailed);
}

async function confirm(entries, probeBoth, sides, soloAll, label = "") {
  if (soloAll) {
    await probeBoth(entries, "solo");
    return false;
  }
  await probeBoth(entries, "secondBatch");
  const checks = [];
  for (const side of sides) {
    const unstable = [];
    const stable = [];
    for (const entry of entries) {
      const { batch, secondBatch } = entry[side];
      const interrupted = [batch, secondBatch].some((answers) => Object.values(answers).some(queryInterrupted));
      (interrupted || !isDeepStrictEqual(batch, secondBatch) ? unstable : stable).push(entry);
    }
    const sample = ranked(stable, `confirm-sample-v1:${side}`).slice(0, CONFIRMATION_SAMPLE_SIZE);
    for (const entry of sample) entry[side].sampled = true;
    await probeBoth([...unstable, ...sample], "solo", [side]);
    checks.push(...sample.map((entry) => entry[side]));
  }
  const fallback = checks.some(({ secondBatch, solo }) => !isDeepStrictEqual(secondBatch, solo));
  if (fallback) {
    console.log(
      `${label}Confirmation sample disagreed with the batches; probing remaining targets solo on both builds.`,
    );
    await probeBoth(entries, "solo");
  }
  return fallback;
}

function exactLookupMiss(answer) {
  return answer.status === "not_found" && answer.reason === SNAPSHOT_DECLARATION_ABSENT;
}

function collectPositions(entries, replays = new Map()) {
  const positions = new Map();
  for (const entry of entries) {
    delete entry.positionalReplay;
    if (!entry.target.declaration) continue;
    const {
      target: { file, line, column },
      project,
      revision,
    } = entry;
    const before = finalAnswer(entry, "base");
    const after = finalAnswer(entry, "head");
    const beforeAbsent = exactLookupMiss(before.refs) || exactLookupMiss(before.rename);
    const afterAbsent = exactLookupMiss(after.refs) || exactLookupMiss(after.rename);
    const beforePresent = before.refs.status === "ok" || before.rename.status === "ok";
    const afterPresent = after.refs.status === "ok" || after.rename.status === "ok";
    if (!(beforeAbsent && afterPresent) && !(afterAbsent && beforePresent)) continue;

    const key = JSON.stringify([project.label, file, line, column]);
    let replay = replays.get(key);
    if (!replay) {
      replay = { target: { file, line, column }, project, revision };
      replays.set(key, replay);
    }
    positions.set(key, replay);
    entry.positionalReplay = replay;
  }
  return positions;
}

function confirmationMethod({ sampled, solo, secondBatch }) {
  if (sampled) return "sample";
  if (solo) return "solo";
  return secondBatch ? "secondBatch" : "batch";
}

function summarizeConfirmation(entries, cache) {
  const timeouts = Object.fromEntries(SIDES.map((side) => [side, { batch: 0, secondBatch: 0, solo: 0 }]));
  const confirmation = Object.fromEntries(SIDES.map((side) => [side, { secondBatch: 0, solo: 0, sample: 0 }]));
  for (const entry of entries) {
    for (const side of SIDES) {
      const answers = entry[side];
      const method = confirmationMethod(answers);
      if (method !== "batch") confirmation[side][method] += 1;
      for (const phase of PHASES) {
        if (answers[phase] && timedOut(answers[phase])) timeouts[side][phase] += 1;
      }
    }
  }
  return { confirmation, timeouts, cache };
}

function summarize(rows, evidence) {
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
    for (const side of SIDES) {
      for (const [operation, answer] of Object.entries(row[side])) {
        if (!queryFailed(answer)) continue;
        const key = `${operation} ${answer.status}`;
        failures[side][key] = (failures[side][key] ?? 0) + 1;
      }
    }
  }
  return {
    targets: rows.length,
    counts,
    rules,
    equivalences,
    ...evidence,
    failures,
  };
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

function appendReplayStats(lines, { confirmation, timeouts, cache }) {
  lines.push("", "| Build | Second batch | Solo | Solo sample |", "| --- | ---: | ---: | ---: |");
  for (const side of SIDES) {
    const { secondBatch, solo, sample } = confirmation[side];
    lines.push(`| ${side} | ${secondBatch} | ${solo} | ${sample} |`);
  }
  lines.push("", "| Build | Phase | Queried | Cached | Targets timed out |", "| --- | --- | ---: | ---: | ---: |");
  for (const side of SIDES) {
    for (const phase of PHASES) {
      const { queried, hits } = cache[side][phase];
      lines.push(`| ${side} | ${phase} | ${queried} | ${hits} | ${timeouts[side][phase]} |`);
    }
  }
}

function markdown(ledger) {
  const { counts, rules, equivalences, fallback, failures, positional } = ledger.summary;
  const lines = [
    "# Answer ledger",
    "",
    `Targets: ${ledger.summary.targets}`,
    "",
    "| Outcome | Targets |",
    "| --- | ---: |",
  ];
  for (const [name, count] of Object.entries(counts)) lines.push(`| ${name} | ${count} |`);
  for (const { message, omittedByKind } of ledger.summary.replayCoverage ?? []) {
    lines.push("", message, "", "| Stored change kind (may overlap) | Not replayed |", "| --- | ---: |");
    for (const [kind, count] of Object.entries(omittedByKind)) lines.push(`| ${kind} | ${count} |`);
    lines.push("", "Stored snapshots do not record rename safety.");
  }
  lines.push("", "| Class | Rule | Targets |", "| --- | --- | ---: |");
  for (const [name, byRule] of Object.entries(rules)) {
    for (const [rule, count] of Object.entries(byRule)) lines.push(`| ${name} | ${rule} | ${count} |`);
  }
  if (Object.keys(equivalences).length) {
    lines.push("", "| Equivalent answer with a recorded change | Targets |", "| --- | ---: |");
    for (const [rule, count] of Object.entries(equivalences)) lines.push(`| ${rule} | ${count} |`);
  }
  lines.push("", `Solo fallback: ${fallback ? "ran after a sample mismatch" : "not needed"}.`);
  appendReplayStats(lines, ledger.summary);
  if (positional.targets) {
    lines.push("", `### Declaration-position replays (${positional.targets})`);
    appendReplayStats(lines, positional);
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
  const customReplay = options.root || options.sample || options.soloAll || options.maxTargets !== DEFAULT_MAX_TARGETS;
  if (!options.reviewCacheDir || customReplay || options.timeoutMs !== 1000 * DEFAULT_TIMEOUT_SECONDS) return undefined;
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
    PHASES.map((phase) => [phase, targetCache(path.join(options.cacheDir, "targets", phase))]),
  );
  const replayStats = () =>
    Object.fromEntries(
      SIDES.map((side) => [side, Object.fromEntries(PHASES.map((phase) => [phase, { hits: 0, queried: 0 }]))]),
    );
  const stats = replayStats();
  const positionalStats = replayStats();
  const activeSides = sharedBuild ? ["base"] : SIDES;
  function makeProbe(stats, label = "") {
    return async (entries, phase, sides = activeSides) => {
      for (const side of sides) {
        const build = side === "base" ? base : head;
        await probeSide(entries, side, phase, build, options, caches[phase], stats[side][phase], label);
      }
      if (sharedBuild) for (const entry of entries) entry.head = entry.base;
    };
  }
  const probeBoth = makeProbe(stats);
  const probePositions = makeProbe(positionalStats, "position ");
  await probeBoth(entries, "batch");
  const candidates = entries.filter((entry) => needsConfirmation(entry, options.soloAll));
  const fallback = await confirm(candidates, probeBoth, activeSides, options.soloAll);
  const positions = collectPositions(candidates);
  let positionEntries = [...positions.values()];
  const soloPositions = options.soloAll || fallback;
  if (!soloPositions) await probePositions(positionEntries, "batch");
  const positionalFallback = await confirm(positionEntries, probePositions, activeSides, soloPositions, "Position: ");
  if (positionalFallback) {
    // A positional sample falsifies the same assumption used for the original targets.
    await probeBoth(candidates, "solo");
    positionEntries = [...collectPositions(candidates, positions).values()];
    await probePositions(positionEntries, "solo");
  }
  const rows = entries.map((entry) => {
    const { project, revision, target, selection, base, head, positionalReplay } = entry;
    const before = finalAnswer(entry, "base");
    const after = finalAnswer(entry, "head");
    const a = positionalReplay ? finalAnswer(positionalReplay, "base") : before;
    const b = positionalReplay ? finalAnswer(positionalReplay, "head") : after;
    const confirmation = Object.fromEntries(SIDES.map((side) => [side, confirmationMethod(entry[side])]));
    const positional = positionalReplay && {
      confirmation: Object.fromEntries(SIDES.map((side) => [side, confirmationMethod(positionalReplay[side])])),
      ...(positionalReplay.base.batch
        ? { batch: { base: positionalReplay.base.batch, head: positionalReplay.head.batch } }
        : {}),
      ...(positionalReplay.base.secondBatch
        ? { secondBatch: { base: positionalReplay.base.secondBatch, head: positionalReplay.head.secondBatch } }
        : {}),
    };
    return {
      project,
      revision,
      target,
      selection,
      solo: Boolean(base.solo || head.solo || positionalReplay?.base.solo || positionalReplay?.head.solo),
      confirmation,
      different: Boolean(positionalReplay) || !isDeepStrictEqual(a, b),
      base: a,
      head: b,
      batch: { base: base.batch, head: head.batch },
      ...(base.secondBatch ? { secondBatch: { base: base.secondBatch, head: head.secondBatch } } : {}),
      ...(positional ? { exactDeclaration: { base: before, head: after }, positional } : {}),
    };
  });
  options.progress = "classifying replayed answers";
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
  const summary = summarize(rows, {
    ...summarizeConfirmation(entries, stats),
    fallback: fallback || positionalFallback,
    positional: {
      targets: positionEntries.length,
      ...summarizeConfirmation(positionEntries, positionalStats),
      fallback: positionalFallback,
    },
  });
  const targets = rows.map(({ project, batch, ...row }) =>
    boundLedgerRow({
      ...row,
      project: project.label,
      ...(row.solo || row.secondBatch ? { batch } : {}),
    }),
  );
  return { schemaVersion: 1, builds: { base: base.id, head: head.id }, sharedBuild, summary, targets };
}

async function run(options) {
  const started = performance.now();
  options.progress = "selecting changed snapshot targets";
  const { entries, coverage } = ledgerInputs(options);
  const replayCoverage = coverage.map((entry) => ({
    ...entry,
    message: `asked ${entry.asked} of ${entry.changed} changed answers in ${entry.project}`,
  }));
  for (const { message } of replayCoverage) console.log(message);
  options.progress = "checking build and snapshot identities";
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
    if (replayCoverage.length) ledger.summary.replayCoverage = replayCoverage;
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
  options.progress = "writing and publishing replay reports";
  fs.mkdirSync(options.out, { recursive: true });
  fs.writeFileSync(path.join(options.out, "ledger.json"), `${JSON.stringify(ledger)}\n`);
  fs.writeFileSync(path.join(options.out, "summary.md"), markdown(ledger));
  if (publish && !ledgerCacheProblem(ledger)) await publish(options.out, LEDGER_FILES);
  const { summary } = ledger;
  console.log(
    `${summary.targets} targets; ${summary.counts.differing} differences (${summary.counts.fix} fix, ${summary.counts.regression} regression, ${summary.counts["conservative-loss"]} conservative-loss, ${summary.counts.unclear} unclear). Elapsed: ${((performance.now() - started) / 1000).toFixed(2)}s.`,
  );
}

async function main(args) {
  if (args[0] === "--probe-turn") return probeTurn(args[1], args[2], Number(args[3]));
  const options = optionsFor(args);
  if (!options) {
    console.log(USAGE.trimEnd());
    return;
  }
  const interrupt = new AbortController();
  options.signal = interrupt.signal;
  const interrupted = (name, exitCode) => () => {
    process.exitCode = exitCode;
    interrupt.abort(Object.assign(new Error(`Interrupted (${name}).`), { signal: name }));
  };
  const sigint = interrupted("SIGINT", 130);
  const sigterm = interrupted("SIGTERM", 143);
  if (options.heavyLock) {
    process.on("SIGINT", sigint);
    process.on("SIGTERM", sigterm);
  }
  const ticker = setInterval(() => {
    console.log(typeof options.progress === "function" ? options.progress() : options.progress);
  }, MINUTE);
  try {
    await run(options);
  } finally {
    clearInterval(ticker);
    process.off("SIGINT", sigint);
    process.off("SIGTERM", sigterm);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode ||= 1;
}
