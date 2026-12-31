import { execFileSync, fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  assertAnswerScratchDirectory,
  discoverPinnedAnswerRoots,
  pinnedAnswerManifest,
} from "../../answer-snapshot-lib.mjs";
import { resolveCorpusPins } from "../../benchmarks/paired-benchmark-lib.mjs";
import { editDiff } from "../outputs/compare.mjs";
import { FIXTURE_EDIT, sampleDeclarations, unionPositions } from "./capture.mjs";
import { addIssues, annotateSources, compareAnswers, compareGroups, groupDifferences, printGroup } from "./report.mjs";
import { loadReviews } from "./reviews.mjs";

const fixture = fileURLToPath(new URL("../../../tests/accuracy/compare-release/cases/mixed/", import.meta.url));
const readJson = (url) => JSON.parse(fs.readFileSync(new URL(url, import.meta.url), "utf8"));
const worker = fileURLToPath(new URL("worker.mjs", import.meta.url));
const reviewFile = new URL("reviewed.json", import.meta.url);
const usage = `Usage: npm run compare:release -- <new-dist> [--old <dist> | --old-version <x.y.z>]
       [--projects <names>] [--corpora <dir>] [--json <file>] [--drop-stale-reviews]

Compares user-visible answers with the last published release (or the build supplied with --old).
By default checks the benchmark projects and the mixed-language fixture. Use comma-separated
project names, 'benchmarks', or 'all'. Point --corpora at the pinned checkouts (default: .local/corpora).
Without --json, the report is written to a temporary path and printed at the end.
Use --drop-stale-reviews to remove review records for other version pairs.`;

function options(argv) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      old: { type: "string" },
      "old-version": { type: "string" },
      projects: { type: "string" },
      corpora: { type: "string", default: ".local/corpora" },
      json: { type: "string" },
      "drop-stale-reviews": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) return undefined;
  if (positionals.length !== 1 || (values.old && values["old-version"])) throw new Error(usage);
  if (values["old-version"] !== undefined && !/^\d+\.\d+\.\d+$/.test(values["old-version"])) {
    throw new Error("--old-version must be a published version such as 3.17.0.");
  }
  const benchmarks = pinnedAnswerManifest();
  const extra = resolveCorpusPins(readJson("projects.json"), readJson("../corpus.json"));
  const available = new Map([...benchmarks, ...extra, { id: "mixed", fixture: true }].map((pin) => [pin.id, pin]));
  const selected = values.projects === undefined ? ["benchmarks", "mixed"] : values.projects.split(",");
  const names = new Set(
    selected.flatMap((name) => {
      if (name === "benchmarks") return benchmarks.map((pin) => pin.id);
      if (name === "all") return [...available.keys()];
      if (!available.has(name))
        throw new Error(`Unknown project '${name}'. Choose from: ${[...available.keys()].join(", ")}.`);
      return [name];
    }),
  );
  return {
    newDist: distPath(positionals[0]),
    old: values.old,
    oldVersion: values["old-version"],
    corpora: path.resolve(values.corpora),
    json: values.json && path.resolve(values.json),
    dropStaleReviews: values["drop-stale-reviews"],
    pins: [...names].map((name) => available.get(name)),
  };
}

function distPath(value) {
  const dist = path.resolve(value);
  if (!fs.statSync(path.join(dist, "index.js"), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`No built package at ${dist}: index.js is missing.`);
  }
  return dist;
}

function installRelease(scratch, version = "latest") {
  if (!process.env.npm_execpath)
    throw new Error("Run through npm run compare:release, or supply a dist folder with --old.");
  execFileSync(
    process.execPath,
    [
      process.env.npm_execpath,
      "install",
      "--prefix",
      scratch,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--no-package-lock",
      "--registry=https://registry.npmjs.org/",
      `@lzehrung/codegraph@${version}`,
    ],
    { stdio: "inherit", windowsHide: true },
  );
  return distPath(path.join(scratch, "node_modules", "@lzehrung", "codegraph", "dist"));
}

function projectInput(corpora, pin) {
  if (pin.fixture) return { directory: fixture, label: pin.id, discovery: {}, fixture: true };
  const [root] = discoverPinnedAnswerRoots(corpora, "", [pin]);
  const [project] = root.projects;
  return { directory: project.directory, label: root.description, discovery: project.buildOptions.discovery };
}

// The two releases never share imported modules, their addon, or their disk and memory caches.
function startSide(label) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.CODEGRAPH_CACHE_DIR;
  delete env.CODEGRAPH_ENGINE;
  const child = fork(worker, [], { env, serialization: "advanced", windowsHide: true, stdio: ["ignore", 2, 2, "ipc"] });
  const done = new Promise((resolve) => child.once("exit", resolve));
  let pending;
  const fail = (message) => pending?.reject(new Error(`${label} build: ${message}`));
  child.on("message", (reply) => {
    if (reply.error) fail(reply.error);
    else pending?.resolve(reply);
  });
  child.on("error", (error) => fail(error.message));
  child.on("exit", (code, signal) => fail(`process ended (${signal ?? code}).`));
  return {
    ask(message) {
      return new Promise((resolve, reject) => {
        pending = { resolve, reject };
        child.send(message, (error) => {
          if (error) fail(error.message);
        });
      }).finally(() => {
        pending = undefined;
      });
    },
    async stop() {
      if (child.connected) child.disconnect();
      await done;
    },
  };
}

async function both(...promises) {
  const settled = await Promise.allSettled(promises);
  const failures = settled.filter(({ status }) => status === "rejected");
  if (failures.length) throw new Error(failures.map(({ reason }) => reason.message).join("\n"));
  return settled.map(({ value }) => value);
}

function proposedEdit(input, scratch, [name, line]) {
  if (input.fixture) ({ file: name, line } = FIXTURE_EDIT);
  const source = fs.readFileSync(path.join(input.directory, name), "utf8");
  const original = path.join(scratch, "before");
  const changed = path.join(scratch, "after");
  const lines = source.split("\n");
  if (input.fixture) lines[line - 1] = lines[line - 1].replace(FIXTURE_EDIT.before, FIXTURE_EDIT.after);
  else lines.splice(line - 1, 0, "");
  fs.writeFileSync(original, source);
  fs.writeFileSync(changed, lines.join("\n"));
  return { place: [name, line, 1], text: editDiff(name, original, changed) };
}

function work(info, reply) {
  return {
    files: info.files,
    ownNames: info.names.length,
    names: reply.goto.length,
    declarations: info.declarations.length,
    references: reply.refs.length,
    referenceSites: reply.referenceSites,
    completeLists: reply.completeLists,
    queries: reply.queries.length,
    outputRows: reply.outputs.length,
    withoutSyntaxTree: info.unsupported,
    milliseconds: { buildAndInventory: info.elapsedMs, ...reply.timings },
  };
}

async function compareProject(input, dists, scratch, reviews, project) {
  const start = performance.now();
  const old = startSide("old");
  const next = startSide("new");
  try {
    const open = (side, dist, label) =>
      side.ask({
        type: "open",
        root: input.directory,
        discovery: input.discovery,
        fixture: input.fixture,
        dist,
        scratch: path.join(scratch, label),
      });
    const [a, b] = await both(open(old, dists.old, "old"), open(next, dists.new, "new"));
    if (!a.names.length || !b.names.length)
      throw new Error(`No names to compare (old ${a.names.length}, new ${b.names.length}).`);
    const names = unionPositions([a.names, b.names], true);
    const declarations = sampleDeclarations(unionPositions([a.declarations, b.declarations]), input.fixture);
    const diff = proposedEdit(input, scratch, declarations[0] ?? names[0]);
    const [before, after] = await both(
      old.ask({ type: "ask", names, declarations, diff }),
      next.ask({ type: "ask", names, declarations, diff }),
    );
    const report = {
      project,
      input: input.label,
      counts: { same: 0, gained: 0, lost: 0, changed: 0 },
      differences: [],
      alsoInOld: [],
      engines: { old: a.engines, new: b.engines },
      work: { old: work(a, before), new: work(b, after) },
    };
    compareAnswers("before", before, after, report.counts, report.differences);
    addIssues(before, after, b.engines, report);
    report.agreement = {
      checkedCompleteLists: after.completeLists,
      knownNonUses: after.harmless,
      issues: after.agreement.length - report.alsoInOld.length,
    };
    if (input.fixture) {
      const [editOld, editNew] = await both(
        old.ask({ type: "edit", verifyCache: false }),
        next.ask({ type: "edit", verifyCache: true }),
      );
      for (const [phase, left, right] of [
        ["after", editOld.after, editNew.after],
        ["incremental", editNew.fresh, editNew.after],
        ["disk", editNew.fresh, editNew.disk],
      ])
        compareAnswers(phase, left, right, report.counts, report.differences);
      addIssues(editOld.after, editNew.after, {}, report, "agreement.after");
      report.edit = {
        place: diff.place,
        cache: editNew.cache,
        milliseconds: { old: editOld.elapsedMs, new: editNew.elapsedMs },
        old: work(editOld.inputs[0], editOld.after),
        new: work(editNew.inputs[0], editNew.after),
        disk: work(editNew.inputs[1], editNew.disk),
        fresh: work(editNew.inputs[2], editNew.fresh),
      };
    }
    annotateSources(input.directory, report.differences);
    annotateSources(input.directory, report.alsoInOld);
    report.groups = groupDifferences(report, reviews);
    report.seconds = (performance.now() - start) / 1000;
    return report;
  } finally {
    await Promise.all([old.stop(), next.stop()]);
  }
}

function packageVersion(dist) {
  const file = path.join(dist, "..", "package.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).version : undefined;
}

async function main(argv, ledger) {
  const run = options(argv);
  if (!run) {
    console.log(usage);
    return;
  }
  const start = performance.now();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-release-"));
  try {
    const old = run.old !== undefined ? distPath(run.old) : installRelease(scratch, run.oldVersion);
    const dists = { old, new: run.newDist };
    const reportPath = run.json ?? `${scratch}-report.json`;
    const protectedRoots = [
      ...run.pins.map((pin) => (pin.fixture ? fixture : path.join(run.corpora, pin.directory ?? pin.id))),
      path.dirname(old),
    ];
    assertAnswerScratchDirectory(reportPath, protectedRoots, run.newDist);
    if (fs.lstatSync(reportPath, { throwIfNoEntry: false })) throw new Error(`Report already exists: ${reportPath}`);
    const versions = { old: packageVersion(old), new: packageVersion(run.newDist) };
    // A checkout keeps the last published version in package.json until release preparation.
    const checkout = fs.existsSync(path.join(path.dirname(run.newDist), ".git"));
    const reviewPair = { old: versions.old, new: checkout ? "next" : versions.new };
    const { active: reviews, previous } = loadReviews(ledger, reviewPair, run.dropStaleReviews);
    if (previous.length) {
      const verb = run.dropStaleReviews ? "Dropped" : "Found";
      const hint = run.dropStaleReviews ? "" : " Use --drop-stale-reviews to remove them.";
      console.error(`${verb} ${previous.length} review records for other version pairs.${hint}`);
    }
    const report = {
      builds: {
        old: { dist: old, version: versions.old },
        new: { dist: run.newDist, version: versions.new },
      },
      reviewPair,
      previousReviews: previous,
      projects: [],
      errors: [],
      staleReviews: [],
      seconds: 0,
    };
    for (const pin of run.pins) {
      const started = performance.now();
      const folder = fs.mkdtempSync(path.join(scratch, "project-"));
      try {
        const result = await compareProject(projectInput(run.corpora, pin), dists, folder, reviews, pin.id);
        report.projects.push(result);
        const { same, gained, lost, changed } = result.counts;
        const { old, new: current } = result.work;
        console.log(
          `${pin.id}: same ${same}, gained ${gained}, lost ${lost}, changed ${changed}, ${result.seconds.toFixed(1)}s` +
            ` | ${current.names} names, ${old.references}/${current.references} lists, ${old.queries}/${current.queries} sampled queries,` +
            ` ${old.outputRows}/${current.outputRows} output rows (old/new)`,
        );
      } catch (error) {
        report.errors.push({ project: pin.id, error: error.message });
        console.error(`${pin.id}: error after ${((performance.now() - started) / 1000).toFixed(1)}s: ${error.message}`);
      } finally {
        fs.rmSync(folder, { recursive: true, force: true });
      }
    }
    const groups = report.projects.flatMap(({ groups }) => groups).sort(compareGroups);
    for (const group of groups) printGroup(group);
    const shared = report.projects.filter(({ alsoInOld }) => alsoInOld.length);
    if (shared.length) {
      const total = shared.reduce((sum, { alsoInOld }) => sum + alsoInOld.length, 0);
      console.log(`Agreement findings also in ${versions.old ?? "the old build"}: ${total} (not regressions)`);
      for (const { project, alsoInOld } of shared) console.log(`  ${project}: ${alsoInOld.length}`);
    }
    const compared = new Set(report.projects.map(({ project }) => project));
    for (const { used, ...entry } of reviews) {
      if (!used && compared.has(entry.project)) {
        report.staleReviews.push(entry);
        console.error(`Stale review: ${entry.project} ${entry.phase} ${entry.surface}: ${entry.reason}`);
      }
    }
    report.seconds = (performance.now() - start) / 1000;
    fs.writeFileSync(reportPath, `${JSON.stringify(report)}\n`, { flag: "wx" });
    const open = groups.reduce((sum, { unreviewed }) => sum + unreviewed, 0);
    console.log(
      `${report.projects.length}/${run.pins.length} projects in ${report.seconds.toFixed(1)}s; ${open} unreviewed. JSON: ${reportPath}`,
    );
    if (report.errors.length || open || report.staleReviews.length || (previous.length && !run.dropStaleReviews))
      process.exitCode = 1;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export async function runComparison(argv, ledger = reviewFile) {
  try {
    await main(argv, ledger);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runComparison(process.argv.slice(2));
}
