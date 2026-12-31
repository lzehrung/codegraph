import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import ts from "typescript";
import { writeDistReceipt } from "./engine-evidence.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const dist = path.join(root, "dist");
const runner = path.join(root, "scripts/test-engine.mjs");
const test = (suite) => `tests/session-journey-${suite}.test.ts`;
const diagnostic = "journey mismatches";

const faults = [
  {
    name: "manifest-change-ignored",
    suite: "ecma",
    mode: "rust",
    signal: "watch reports package change",
    file: "src/engine/build.ts",
    before: '  clock("engine-manifests");',
    after:
      '  if (history) {\n    const previous = mutantManifests.get(history);\n    if (previous) manifests.splice(0, manifests.length, ...previous);\n    else mutantManifests.set(history, manifests);\n  }\n  clock("engine-manifests");',
    declare: "const mutantManifests = new WeakMap<EngineHistory, EngineManifest[]>();\n",
  },
  {
    name: "reopen-skips-change",
    suite: "state",
    mode: "off",
    filter: "reopens after a changed declaration",
    signal: "changed declaration on reopen",
    file: "src/indexer/build-index.ts",
    before: "    if (canSkipFileValidation) {",
    after:
      "    if (canSkipFileValidation || (manifest && !inputsChanged)) {\n      changedFiles.clear();\n      staleSignatureFiles.clear();",
  },
  {
    name: "stale-detailed-graph",
    suite: "mixed",
    mode: "rust",
    signal: "staged new caller",
    detail: "callers target.ts::joined",
    file: "src/agent/session.ts",
    before: "    cachedSymbolGraph = undefined;\n    cachedBasicSymbolGraph = undefined;",
    after: "    cachedBasicSymbolGraph = undefined;",
  },
  {
    name: "staged-file-missed",
    suite: "mixed",
    mode: "off",
    signal: "staged new caller",
    detail: "refs target.ts:1:17",
    file: "src/util/git.ts",
    before:
      '    const pathCount = status.startsWith("R") || status.startsWith("C") ? 2 : 1;\n    const rel = fields[index + pathCount];\n    index += pathCount;',
    after:
      '    const pathCount = status.startsWith("R") || status.startsWith("C") ? 2 : 1;\n    const rel = fields[index + pathCount];\n    index += pathCount;\n    if (status === "A") continue;',
  },
  {
    name: "failed-update-published",
    suite: "state",
    mode: "rust",
    filter: "rejected publication",
    signal: "failed update must not be published",
    file: "src/indexer/build-index.ts",
    before:
      '  opts?.onProgress?.({\n    type: "progress",\n    phase,\n    mode,\n    message,\n    current: phase === "complete" ? total : 0,\n    total,\n    ...(elapsedMs !== undefined ? { elapsedMs } : {}),\n  });',
    after:
      '  try {\n    opts?.onProgress?.({ type: "progress", phase, mode, message, current: total, total });\n  } catch {\n    // Mutant: continue publishing after the client rejected completion.\n  }',
  },
  {
    name: "joined-edge-dropped",
    suite: "mixed",
    mode: "rust",
    signal: "initial graph",
    detail: "graph caller.ts::caller",
    file: "src/engine/graph.ts",
    before: "    const label = labels[words[at + 4]!]!;",
    after:
      '    const label = labels[words[at + 4]!]!;\n    if (label === "calls" && words[at] !== words[at + 2]) continue;',
  },
  {
    name: "case-only-rename-lost",
    suite: "mixed",
    mode: "off",
    signal: "stage the case-only rename and delete peer",
    file: "src/indexer/build-cache/manifest.ts",
    before: "      canonicalFile = normalizePath(path.resolve(projectRoot, relativeFile));",
    after: "      canonicalFile = normalizePath(path.resolve(projectRoot, relativeFile.toLowerCase()));",
  },
  {
    name: "unreadable-treated-as-absent",
    suite: "mixed",
    mode: "off",
    signal: "unreadable peer",
    file: "src/indexer/navigation-references.ts",
    before:
      '      if (!isQuerySourceUnavailable(error)) throw error;\n      return { scope: "indexed_candidates", state: "partial", reasons: ["parser_degraded"], affectedFiles: [file] };',
    after: "      if (!isQuerySourceUnavailable(error)) throw error;\n      continue;",
  },
  {
    name: "embedded-script-skipped",
    suite: "ecma",
    mode: "off",
    signal: 'Symbol path "Tile.svelte::fromSvelte" was not found',
    detail: "ECMA: ignored package maps, paths, and embedded scripts",
    file: "src/languages/sfc.ts",
    before: '  const scriptBlocks = blocks.filter((b) => b.type === "script");\n  const scriptLangId',
    after: "  const scriptBlocks: SFCBlock[] = [];\n  const scriptLangId",
  },
  {
    name: "wrong-engine-used",
    suite: "mixed",
    mode: "rust",
    signal: "ENGINE_ROUTE",
    file: "src/engine/selection.ts",
    before: "  if (!state?.loaded) return undefined;",
    after: "  if (!state?.loaded || isRust) return undefined;",
  },
  {
    name: "old-addon-loaded",
    suite: "mixed",
    mode: "rust",
    signal: "ENGINE_ADDON",
    file: "packages/codegraph-native/build.rs",
    before: "    napi_build::setup();",
    after: "    napi_build::setup();\n    // This checkout is newer than the still-loaded same-layout addon.",
  },
  {
    name: "stale-dist-loaded",
    suite: "mixed",
    mode: "rust",
    signal: "ENGINE_DIST",
    file: "dist/engine/selection.js",
    before: "const ENGINE_LAYOUT = 32;",
    after: "const ENGINE_LAYOUT = 31;",
  },
  {
    name: "mcp-coverage-dropped",
    suite: "mixed",
    mode: "off",
    signal: "initial graph",
    detail: "coverage:undefined",
    file: "src/mcp/handlers.ts",
    before: "      ...(referenceCoverage ? { referenceCoverage } : {}),",
    after: "      // Mutant: the stdio response loses reference coverage.",
  },
];

function run(mode, selection, filter, workers = 4) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.CODEGRAPH_CACHE_DIR;
  const args = [runner, mode, selection, `--maxWorkers=${workers}`, "--reporter=dot", "--no-color"];
  if (filter) args.push("-t", filter);
  const start = performance.now();
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 95_000,
  });
  if (result.error) throw result.error;
  return {
    code: result.status,
    output: result.stdout + result.stderr,
    seconds: ((performance.now() - start) / 1000).toFixed(2),
  };
}

function tryFault(fault) {
  const source = path.join(root, fault.file);
  const original = fs.readFileSync(source, "utf8");
  if (original.indexOf(fault.before) < 0 || original.indexOf(fault.before) !== original.lastIndexOf(fault.before)) {
    throw new Error(`${fault.name}: mutation anchor must occur once`);
  }
  const mutant = original.replace(fault.before, () => fault.after);
  const text = fault.declare ? mutant + "\n" + fault.declare : mutant;
  const files = new Map([[source, { original, text }]]);
  if (fault.file.startsWith("src/")) {
    const output = path.join(dist, fault.file.slice(4).replace(/\.ts$/, ".js"));
    const emitted = ts.transpileModule(text, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext, verbatimModuleSyntax: true },
      fileName: source,
      reportDiagnostics: true,
    });
    if (emitted.diagnostics?.length) throw new Error(`${fault.name}: invalid TypeScript mutation`);
    files.set(output, { original: fs.readFileSync(output), text: emitted.outputText });
  }
  const receipt = path.join(dist, ".engine-build.json");
  const previousReceipt = fs.readFileSync(receipt);
  try {
    for (const [file, { text }] of files) fs.writeFileSync(file, text);
    if (files.size > 1) writeDistReceipt(root); // The deliberate TypeScript source change was really compiled.
    return run(fault.mode, test(fault.suite), fault.filter, 2);
  } finally {
    for (const [file, { original }] of files) fs.writeFileSync(file, original);
    fs.writeFileSync(receipt, previousReceipt);
  }
}

const requested = process.argv.slice(2);
const known = new Set(faults.map(({ name }) => name));
for (const name of requested) if (!known.has(name)) throw new Error(`Unknown fault: ${name}`);
const selected = requested.length ? faults.filter(({ name }) => requested.includes(name)) : faults;
const controls = new Map();
for (const { mode, suite, filter } of selected) {
  const args = requested.length ? [mode, test(suite), filter, 2] : [mode, "session-journey"];
  controls.set(JSON.stringify(args), args);
}
for (const args of controls.values()) {
  const baseline = run(...args);
  const [mode, selection] = args;
  if (baseline.code !== 0) throw new Error(`${mode}/${selection} baseline failed:\n${baseline.output}`);
  console.log(`BASELINE ${mode} ${baseline.seconds}s (${selection})`);
}
for (const fault of selected) {
  const result = tryFault(fault);
  let decisive = result.output.includes(`${fault.signal}: ${diagnostic}`);
  if (fault.signal.startsWith("ENGINE_") || fault.filter || fault.detail) {
    decisive ||= result.output.includes(fault.signal);
  }
  if (fault.detail) decisive &&= result.output.includes(fault.detail);
  if (result.code === 1 && decisive)
    console.log(`CAUGHT ${fault.name} ${fault.mode}/${fault.suite} ${result.seconds}s (${fault.signal})`);
  else {
    console.error(`MISSED ${fault.name} ${fault.mode}/${fault.suite}: ${result.output}`);
    process.exitCode = 1;
  }
}
