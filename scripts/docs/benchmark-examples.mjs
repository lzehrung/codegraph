import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { excerpt, keepBlocks, keepLines, renderJson, splitLines } from "./doc-examples-format.mjs";
import { copyCommittedFixture, spawnExampleNode } from "./doc-examples-runtime.mjs";

const importScript = (root, relative) => import(pathToFileURL(path.join(root, relative)).href);

/** The sample project's real TypeScript files that Codegraph indexes, as the accuracy harness requests them. */
const TYPESCRIPT_FILE = /\.(?:[cm]?ts|tsx)$/iu;
const relative = (project, file) => path.relative(project, file).replaceAll("\\", "/");
const absolute = (project, file) => path.resolve(project, file).replaceAll("\\", "/");

/**
 * The accuracy harness on the sample project. `npm run accuracy` only accepts its pinned repositories, so this runs the
 * same TypeScript oracle and the same scoring and report functions on the sample project instead. It scores `goto` at
 * the oracle's sampled sites and `refs` at its sampled declarations, and leaves the call-edge columns out.
 */
async function accuracySample({ tour, root, scratch }) {
  const project = tour.copy("accuracy");
  const lib = await importScript(root, "scripts/accuracy/accuracy-lib.mjs");
  const api = await importScript(root, "dist/indexer.js");
  const index = await api.buildProjectIndex(project, { cache: "off" });
  const files = [...index.modules.values()]
    .map((module) => relative(project, module.file))
    .filter((file) => TYPESCRIPT_FILE.test(file))
    .sort();
  const request = { schemaVersion: 1, language: "typescript", files, seed: 1, maxSites: 400, maxDeclarations: 80 };
  const requestPath = path.join(scratch, "accuracy-request.json");
  const oraclePath = path.join(scratch, "accuracy-oracle.json");
  fs.writeFileSync(requestPath, JSON.stringify(request));
  const oracleScript = path.join(root, "scripts", "accuracy", "oracles", "typescript", "oracle.mjs");
  const { status } = await spawnExampleNode(
    [oracleScript, "--root", project, "--request", requestPath, "--output", oraclePath],
    scratch,
  );
  if (status !== 0) throw new Error("The accuracy oracle failed.");
  const oracle = JSON.parse(fs.readFileSync(oraclePath, "utf8"));
  const sites = [];
  for (const site of oracle.sites) {
    const result = await api.goToDefinition(index, { ...site, file: absolute(project, site.file) });
    const answer =
      result.status === "ok"
        ? {
            status: result.status,
            definition: {
              file: relative(project, result.definition.file),
              line: result.definition.range.start.line,
              column: result.definition.range.start.column,
            },
          }
        : { status: result.status, reason: result.reason };
    sites.push({
      site,
      answer,
      definition: lib.scoreDefinition(site, answer),
      caller: null,
      edges: [],
      edge: "excluded-enclosing",
    });
  }
  const declarations = [];
  for (const declaration of oracle.declarations) {
    const result = await api.findReferences(index, { ...declaration, file: absolute(project, declaration.file) });
    const answer = { status: result.status, references: [], coverage: "unavailable" };
    if (result.status === "ok") {
      answer.references = result.references.map(({ file, range }) => ({
        file: relative(project, file),
        line: range.start.line,
        column: range.start.column,
      }));
      answer.coverage = result.referenceCoverage.state;
    }
    declarations.push({ declaration, answer, score: lib.scoreReferences(declaration, answer) });
  }
  const repository = { id: "doc-tour", language: "typescript", url: "https://example.invalid", commit: "0".repeat(40) };
  const report = {
    repository,
    request,
    oracle,
    sites,
    declarations,
    summary: lib.summarizeResults(sites, declarations),
    timings: {},
    runtimeMs: 0,
  };
  return lib.renderReport([report]);
}

/**
 * The answer ledger on the sample project: three explicit positions, with the same build as base and head. Resolves
 * with the report that the ledger writes and the first target's record from `ledger.json`.
 */
async function ledgerSample({ tour, root, scratch }) {
  const project = tour.copy("ledger");
  const targets = [
    { file: "src/invoice.ts", line: 6, column: 19 },
    { file: "src/pricing.ts", line: 3, column: 17 },
    { file: "src/order-service.ts", line: 15, column: 3 },
  ];
  const targetsPath = path.join(scratch, "ledger-targets.json");
  const out = path.join(scratch, "ledger-out");
  fs.writeFileSync(targetsPath, JSON.stringify(targets));
  const dist = path.join(root, "dist");
  const script = path.join(root, "scripts", "answer-ledger.mjs");
  const args = [
    script,
    "--base-dist",
    dist,
    "--head-dist",
    dist,
    "--out",
    out,
    "--root",
    project,
    "--targets",
    targetsPath,
  ];
  const { status } = await spawnExampleNode(args, scratch);
  if (status !== 0) throw new Error("The answer ledger failed.");
  return {
    summary: fs.readFileSync(path.join(out, "summary.md"), "utf8"),
    ledger: JSON.parse(fs.readFileSync(path.join(out, "ledger.json"), "utf8")),
  };
}

/**
 * The measurement worker of the paired benchmark on the sample project. `npm run bench:paired` only accepts its pinned
 * corpora, so this runs the same worker (`measure-operation.mjs`) for some operations, one fresh process each, and
 * resolves with the counters of each result. Times are not stable, so the caller shows them as a placeholder.
 */
async function pairedSample({ tour, root, scratch }) {
  const project = tour.copy("paired");
  const plan = path.join(scratch, "paired-plan.json");
  const cache = path.join(scratch, "paired-cache");
  const worker = path.join(root, "scripts", "benchmarks", "measure-operation.mjs");
  const measure = async (operation) => {
    const args = ["--expose-gc", worker, root, project, operation, cache, plan];
    const { status, stdout } = await spawnExampleNode(args, scratch, { cwd: project });
    if (status !== 0) throw new Error(`The ${operation} measurement failed.`);
    return JSON.parse(stdout.trim().split("\n").pop());
  };
  const settings = { buildOptions: { threads: 1, nativeThreads: 1, discovery: { includeGlobs: [], ignoreGlobs: [] } } };
  fs.writeFileSync(plan, JSON.stringify({ ...settings, touchExtension: ".ts", comment: "//" }));
  // `prepare` picks the sites to query; every version of a real run reuses this plan.
  const { files, touch, sites, gotoSites, queries } = await measure("prepare");
  fs.writeFileSync(
    plan,
    JSON.stringify({ ...settings, touchExtension: ".ts", comment: "//", files, touch, sites, gotoSites, queries }),
  );
  await measure("nochange");
  const samples = {};
  for (const operation of ["nochange", "onefile", "graph", "refs", "goto"]) {
    const { op, memory, report, ...counters } = await measure(operation);
    samples[op] = { ...counters, ms: "<time>" };
  }
  return samples;
}

/** The census of ERROR and MISSING nodes for two fixed Rust files, so a corpus addition does not change the page. */
async function censusSample({ root, scratch }) {
  // Its own directory: other examples copy corpus files into the shared scratch directory.
  const directory = path.join(scratch, "census");
  fs.mkdirSync(directory, { recursive: true });
  for (const file of ["calc.rs", "field_error.rs"]) {
    copyCommittedFixture(root, directory, `tests/edge-corpus/rust/crate/src/${file}`);
  }
  const script = path.join(root, "scripts", "edge-corpus-census.mjs");
  const { status, stdout } = await spawnExampleNode([script, "--root", directory], scratch);
  if (status !== 0) throw new Error("The edge corpus census failed.");
  return stdout;
}

/**
 * Examples for the benchmark pages and `docs/adding-language-support.md`. Each sample runs the real tool or its real
 * worker on the sample project, or reads a committed result, and never uses a pinned corpus. The slow samples start
 * here, with the other commands of the tour.
 */
export function benchmarkExamples({ tour, root, scratch }) {
  const context = { tour, root, scratch };
  const accuracy = tour.pooled(() => accuracySample(context));
  const ledger = tour.pooled(() => ledgerSample(context));
  const paired = tour.pooled(() => pairedSample(context));
  const census = tour.pooled(() => censusSample({ root, scratch }));
  const page = (name) => `docs/benchmarks/${name}.md`;
  return [
    {
      id: "paired-sample",
      page: page("paired"),
      language: "json",
      async run() {
        return `// Counters of one sample per operation, as stored under samples.base and samples.head\n${renderJson(await paired)}`;
      },
    },
    {
      id: "accuracy-sample",
      page: page("accuracy"),
      language: "text",
      async run() {
        const lines = splitLines(await accuracy);
        const find = (prefix) => lines.find((line) => line.startsWith(prefix));
        const wrongAt = lines.findIndex((line) => line.startsWith("### First 20"));
        const wrong = lines.slice(wrongAt).filter(Boolean);
        const end = wrong.findIndex((line, index) => index && line.startsWith("#"));
        const table = [find("| Scope |"), find("| --- |"), find("| doc-tour |")];
        return [...table, "", ...(end < 0 ? wrong : wrong.slice(0, end))].join("\n");
      },
    },
    {
      id: "ledger-summary",
      page: page("answer-ledger"),
      language: "text",
      async run() {
        const { summary } = await ledger;
        return keepBlocks(summary, (block) =>
          /^(?:# Answer ledger|Targets:|\| Outcome|Base and head share)/u.test(block),
        );
      },
    },
    {
      id: "ledger-target",
      page: page("answer-ledger"),
      language: "json",
      async run() {
        const { ledger: result } = await ledger;
        const shape = {
          target: true,
          different: true,
          base: {
            goto: { status: true, definition: { file: true, name: true, kind: true } },
            refs: { status: true, coverage: true },
          },
        };
        const target = excerpt(result.targets[0], shape, { quiet: ["base"] });
        return `// ledger.json, targets[0]\n${renderJson(target)}`;
      },
    },
    {
      id: "language-census",
      page: "docs/adding-language-support.md",
      language: "console",
      async run() {
        const picked = keepLines(await census, (line) =>
          /^(?:Language|rust) |^ {2}ERROR .*field_error\.rs:3 /u.test(line),
        );
        // The finding's source text holds \n escapes, which the privacy check reads as paths.
        const output = picked.replace(/^( {2}ERROR \S+:\d+) .*$/gmu, "$1 ...");
        return `$ npm run census:edge-corpus\n${output}`;
      },
    },
    {
      id: "language-snapshot",
      page: "docs/adding-language-support.md",
      language: "text",
      run() {
        const file = copyCommittedFixture(root, scratch, "tests/snapshots/answers/zig.txt");
        const keep = (line) => /^(?:# Generated|file main\.zig|goto main\.zig:(?:1:7|4:8) )/u.test(line);
        return Promise.resolve(keepLines(fs.readFileSync(file, "utf8"), keep).replace(/ prov=.*$/gmu, " prov=..."));
      },
    },
  ];
}
