import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { apply, getBlob } from "./fixture.mjs";
import { checkContract, compare, decode, encode, expected, project } from "./format.mjs";
import { effective } from "./capture.mjs";
import { compareQuestion } from "./gaps.mjs";
import { openEngine } from "../accuracy/shared/engine.mjs";
import { engineMode } from "./engine-evidence.mjs";

const dist = path.resolve(import.meta.dirname, "../../dist");
const load = (file) => import(pathToFileURL(path.join(dist, file + ".js")).href);
/** For each index, its root, recorded case and generation, the index it updated and the one that replaced it. */
export const lineage = new WeakMap();

let engine;
/** The built engine, behind the calls a recording names. */
export function loadEngine() {
  return (engine ??= importEngine());
}

async function importEngine() {
  const [api, navigation, rename, cache, parse, build, discovery, plans, paths, graphs, analysis, symbols] =
    await Promise.all([
      openEngine(dist),
      load("indexer/navigation"),
      load("agent/rename-preview"),
      load("indexer/build-cache"),
      load("indexer/parse-context"),
      load("indexer/build-index"),
      load("util/project-files"),
      load("indexer/incremental-plan"),
      load("util/paths"),
      load("graphs/symbol-graph"),
      load("analysis-summary"),
      load("agent/symbol-lookup"),
    ]);
  return {
    checkEngine: api.checkEngine,
    resetIdentity: paths.resetFileIdentityCaseSensitivityForTests,
    project,
    buildProjectIndex: api.buildProjectIndex,
    buildProjectIndexIncremental: api.buildProjectIndexIncremental,
    buildProjectIndexFromFiles: api.buildProjectIndexFromFiles,
    async tryLoadProjectIndexSnapshot(root, options, input, parent) {
      const manifest = await cache.loadManifest(root, options);
      if (!manifest) throw new Error("missing disk manifest on reopen");
      const snapshot = await cache.tryLoadProjectIndexSnapshot(
        root,
        options,
        manifest,
        undefined,
        input.verifyConfig ? parent.index.resolverConfigInputs?.signature : undefined,
        input.verifyResolver ? manifest.resolverEnvironmentFingerprint : undefined,
      );
      if (snapshot || engineMode() !== "rust") return snapshot?.index ?? null;
      // Rust facts live beside the stored projection. Attest the real build that restores them.
      const report = { timings: {} };
      const index = await api.buildProjectIndexIncremental(root, { ...options, report });
      api.checkEngine(index, effective(index, options).selected, "disk snapshot reopen");
      return report.files.parsed ? null : index;
    },
    async buildDiscoveredProjectIndex(root, options, plan) {
      const discoveryContext = discovery.createProjectDiscoveryContext(root);
      const args = [root, options, discoveryContext];
      const input = {};
      if (plan) {
        const actual =
          plan.kind === "sourceListing"
            ? await build.discoverIndexSources(...args)
            : await plans.resolveIncrementalFilePlan(...args);
        if (!actual) throw new Error(`missing ${plan.kind} at discovery`);
        compare(plan.files, actual.files);
        input[plan.kind] = actual;
      }
      return build.buildDiscoveredProjectIndex(root, { ...options, discoveryContext }, input);
    },
    buildGraphDelta: api.buildGraphDelta,
    collectGraph: api.collectGraph,
    getUnresolvedImports: api.getUnresolvedImports,
    goToDefinition: api.goToDefinition,
    goToDefinitionById: api.goToDefinitionById,
    findReferences: api.findReferences,
    findReferencesById: api.findReferencesById,
    findUsageReferences: navigation.findUsageReferences,
    findRenameReferences: navigation.findRenameReferences,
    buildSymbolGraphDetailed: api.buildSymbolGraphDetailed,
    buildSymbolGraph: api.buildSymbolGraph,
    previewRenameInSnapshot: rename.previewRenameInSnapshot,
    parseNavigationContext: parse.parseNavigationContext,
    symbolId: api.symbolId,
    defNodeId: graphs.defNodeId,
    definitionWithId: symbols.definitionWithId,
    summarizeAnalysis: analysis.summarizeAnalysis,
    clearMemoryCache: cache.clearMemoryCache,
    closeDiskCacheDatabase: cache.closeDiskCacheDatabase,
  };
}

async function observe(root, run) {
  let value;
  try {
    value = await run();
  } catch (error) {
    return { type: "throw", error: encode(root, error) };
  }
  return { type: "return", value: encode(root, value) };
}

function signatures(files) {
  const map = new Map();
  for (const file of files) {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat) map.set(file, { size: stat.size, mtimeMs: stat.mtimeMs });
  }
  return map;
}

async function answer(api, root, blobs, record, step) {
  const { kind } = step;
  const { index } = record;
  if (kind === "modules" || kind === "fileGraph") return api.project(index, kind);
  if (kind === "collectGraph" || kind === "buildGraphDelta") return record.result;
  const input = decode(root, step.input);
  if (kind === "getUnresolvedImports") return api.getUnresolvedImports(index?.graph ?? record.result, ...input.args);
  if (kind === "previewRenameInSnapshot") {
    const { files, analysis, graph } = input.snapshot;
    const snapshot = { root: input.snapshot.root, files, analysis, index, fileGraph: index.graph };
    if (input.snapshot.signatures) snapshot.fileSignatures = record.signatures;
    if (graph === "empty") snapshot.symbolGraph = { nodes: new Map(), edges: [] };
    else if (graph === "detailed") snapshot.symbolGraph = record.graph ??= await api.buildSymbolGraphDetailed(index);
    else {
      snapshot.symbolGraph = record.graphs?.get(graph);
      if (!snapshot.symbolGraph) throw new Error(`missing snapshot graph ${graph}`);
    }
    return api.previewRenameInSnapshot(snapshot, input.request, input.freshness);
  }
  if (input.context) {
    const source = getBlob(blobs, input.context.blob, "query context").toString();
    const parsed = await api.parseNavigationContext(input.request.file, index.languageExtensions, source);
    if (parsed.sup.id !== input.context.language) throw new Error("wrong parsed-context language");
    return api.goToDefinition(index, input.request, parsed);
  }
  if (input.handle !== undefined) return api[kind](index, input.handle);
  const value = await api[kind](index, ...input.args);
  if (kind === "buildSymbolGraphDetailed" || kind === "buildSymbolGraph") {
    (record.graphs ??= new Map()).set(step.id, value);
  }
  return value;
}

function builder(api, root, directory, step, records) {
  const { options, files, plan } = decode(root, step.input);
  if (!Object.hasOwn(api, step.kind)) throw new Error(`unknown builder ${step.kind}`);
  for (const key of ["cacheDir", "cacheLocation"]) {
    const location = options[key];
    if (location === undefined || location === "project" || location === "repo") continue;
    if (!Number.isSafeInteger(location.anchor)) throw new Error("invalid cache anchor");
    options[key] = path.join(directory, `cache-${location.anchor}`);
  }
  // Never let repo-anchor discovery create a cache in an ancestor of the replay directory.
  if (!options.cacheDir && (!options.cacheLocation || options.cacheLocation === "repo")) {
    options.cacheLocation = "project";
  }
  const args = files ? [root, files, options] : [root, options];
  if (step.kind === "buildDiscoveredProjectIndex") args.push(plan);
  if (step.kind === "tryLoadProjectIndexSnapshot") args.push(step.input, records.get(step.parent));
  return { run: () => api[step.kind](...args), options };
}

/** The position a recorded question asks about. */
export function place({ input }) {
  const { file, line, column, def } = input?.args?.[0] ?? input?.request ?? {};
  if (def) return `${def.file.$path}:${def.range.start.line}:${def.range.start.column} ${def.localName}`;
  if (line) return `${file.$path}:${line}:${column}`;
  const handle = input?.handle ?? input?.request?.handle;
  return handle?.$path ? `${handle.$path}${handle.suffix}` : handle;
}

export async function replayCase(entry, blobs, base, api, hooks) {
  checkContract(entry);
  return runCase(entry, blobs, base, api ?? (await loadEngine()), hooks);
}

/**
 * @param {object} [hooks]
 * @param {(root: string, index: object, step: object) => Promise<void>} [hooks.visit] asks about a whole project at a `site` step
 * @param {(step: object, ask: (engine: object) => Promise<object>) => Promise<void>} [hooks.judge] asks other engines a recorded question
 * @param {boolean} [hooks.byContract] compares the recorded questions as the engine contract says
 */
export async function runCase(entry, blobs, base, api, { visit, judge, byContract } = {}) {
  const directory = fs.mkdtempSync(path.join(base, "case-"));
  const root = path.join(directory, "project");
  fs.mkdirSync(root);
  const records = new Map();
  const parents = new Map();
  const reports = [];
  let questions = 0;
  let step;
  let openSnapshot;
  let caseInsensitive;
  try {
    for (step of entry.steps) {
      const { generation, op, kind } = step;
      if (op === "close") {
        if (step.cache === "memory") {
          api.clearMemoryCache();
          parents.delete("memory");
        } else {
          api.closeDiskCacheDatabase(root, records.get(parents.get("disk")).options);
          openSnapshot = undefined;
        }
      } else if (op === "reopen") {
        if (parents.get(step.cache) !== step.parent) throw new Error("wrong cache generation to reopen");
        // The next index call opens the disk cache. Never silently recreate it from a saved answer.
      } else if (op === "build" || op === "update") {
        if (records.has(generation)) throw new Error("duplicate generation");
        if (step.input.caseInsensitive !== caseInsensitive) {
          caseInsensitive = step.input.caseInsensitive;
          api.resetIdentity(caseInsensitive);
        }
        const { run, options } = builder(api, root, directory, step, records);
        const mode = options.cache ?? "off";
        if (op === "update" && (!step.parent || parents.get(mode) !== step.parent))
          throw new Error("wrong update parent generation");
        if (step.input.prime) {
          if (op !== "build" || mode !== "disk" || step.input.plan?.kind !== "incrementalPlan")
            throw new Error("invalid cache prime");
          const index = await api.buildProjectIndex(root, options);
          api.checkEngine(index, effective(index, options).selected, `${entry.id}/${generation} cache prime`);
        }
        // Public disk builds close their own database; a direct snapshot read leaves its rows open.
        if (kind === "tryLoadProjectIndexSnapshot") openSnapshot = options;
        if (step.observed) {
          const result = await observe(root, async () => {
            const value = await run();
            if (kind === "tryLoadProjectIndexSnapshot") return value;
          });
          reports.push(...compare(expected(step), result));
          continue;
        }
        const result = await run();
        if (!result) throw new Error(`no index from ${kind}`);
        if (kind === "collectGraph" || kind === "buildGraphDelta") records.set(generation, { result, options });
        else {
          const settings = effective(result, options);
          if (step.effective) compare(step.effective, encode(root, settings));
          if (kind !== "tryLoadProjectIndexSnapshot")
            api.checkEngine(result, settings.selected, `${entry.id}/${generation}`);
          records.set(generation, { index: result, options, signatures: signatures(settings.selected) });
          const parent = records.get(step.parent)?.index;
          lineage.set(result, { root, id: entry.id, generation, parent });
          if (parent) lineage.get(parent).next = result;
        }
        if (mode !== "off" && kind !== "tryLoadProjectIndexSnapshot") parents.set(mode, generation);
      } else if (op === "ask") {
        const record = records.get(generation);
        if (!record) throw new Error("unknown generation");
        const ask = (engine, from) => observe(root, () => answer(engine, root, blobs, from, step));
        const contractCase = byContract && entry.id;
        for (const report of compareQuestion(step, await ask(api, record), entry.steps, contractCase))
          reports.push({ test: step.test, question: step.id, ...report });
        questions++;
        await judge?.(step, (engine) => ask(engine, { ...record, graphs: new Map(record.graphs) }));
      } else if (op === "site") await visit(root, records.get(generation).index, step);
      else apply(root, blobs, step);
    }
    return { questions, reports };
  } catch (error) {
    const { test, generation, id, kind, op } = step ?? {};
    const position = [entry.id, test, generation, id, kind ?? op, op === "ask" && place(step)]
      .filter(Boolean)
      .join(" ");
    throw Object.assign(new Error(`${position}: ${error.message}`, { cause: error }), { step });
  } finally {
    if (openSnapshot) api.closeDiskCacheDatabase(root, openSnapshot);
    if (caseInsensitive !== undefined) api.resetIdentity();
    api.clearMemoryCache();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** Replay the recorded questions of some cases. */
export async function replayRecorded(entries, blobs, base, api, byContract) {
  const result = { cases: 0, questions: 0, failures: [], reports: [] };
  for (const entry of entries) {
    result.cases++;
    try {
      const { questions, reports } = await replayCase(entry, blobs, base, api, { byContract });
      if (questions !== entry.contract.questions) throw new Error(`${entry.id}: missing questions`);
      result.questions += questions;
      for (const report of reports) result.reports.push({ case: entry.id, ...report });
    } catch (error) {
      result.failures.push({ id: entry.id, test: error.step?.test, error: error.message });
    }
  }
  return result;
}
