import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { engineMode, portedFamilies, requireEngineReport, verifyCheckout } from "../../conform/engine-evidence.mjs";
import { copyInput, withTempTree } from "./projects.mjs";
import { positionKey } from "./scorer.mjs";

const BUILD = { cache: "off", threads: 1, logLevel: "silent", useNativeWorkers: false };

/** Refuses anything but the installed release. A checkout has the name and the version of the last one too. */
export function requireRelease(dist, released) {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(dist, "..", "package.json"), "utf8"));
  const isInstalled = path.basename(path.resolve(dist, "../../..")) === "node_modules";
  if (!isInstalled || manifest.name !== "@lzehrung/codegraph" || manifest.version !== released)
    throw new Error(
      `Expected installed @lzehrung/codegraph ${released}. Leave out --released for a build of a checkout.`,
    );
}

export async function openEngine(dist, { released } = {}) {
  const load = (name) => import(pathToFileURL(path.resolve(dist, name)).href);
  async function installedAddon() {
    requireRelease(dist, released);
    const { loadedEngineAddon, isOnlyInRust } = await load("engine/selection.js");
    const addon = loadedEngineAddon();
    if (!addon?.digest || !addon.layout) throw new Error("The release did not load its native addon.");
    const onlyInRust = [
      "csharp",
      "go",
      "js",
      "java",
      "php",
      "python",
      "rust",
      "scss",
      "sql",
      "terraform",
      "zig",
    ].filter((id) => isOnlyInRust?.(id));
    if (onlyInRust.includes("java")) onlyInRust.push("jvm");
    return { ...addon, onlyInRust, ported: await portedFamilies(dist) };
  }
  const [api, parsed, preview, analysis, addon, languages, known] = await Promise.all([
    load("index.js"),
    load("indexer/parsed-cache.js"),
    load("agent/rename-preview.js"),
    load("analysis-summary.js"),
    released ? installedAddon() : verifyCheckout(dist),
    load("languages.js"),
    // Up to version 3.17 another module has the families.
    load("languages/families.js").catch(() => load("indexer/dependency-recorder.js")),
  ]);
  if (!api.isNativeTreeSitterAvailable()) throw new Error("The scorer requires a native-enabled engine build.");
  return {
    ...api,
    ...parsed,
    ...preview,
    ...analysis,
    /** A project can have files that this version does not read: every question there stays without an answer. */
    reads: (file) => !!languages.supportForFileWithoutHeaderSample(file),
    checkEngine(index, files, context) {
      const families = new Set();
      for (const file of files) {
        const support = languages.supportForFileWithoutHeaderSample(file, index.languageExtensions);
        if (support) families.add(known.dependencyFamilyOfLanguage(support.id));
      }
      // No engine answers for a project without files.
      if (!families.size && !index.byFile.size) return;
      requireEngineReport(index.buildReport, addon, engineMode(), context, families);
    },
  };
}

/**
 * Indexes a scratch copy of `files` (plus `support` files that are read but not
 * indexed) and hands the callback a probe over positions in `table`. `nameAt` moves the start of a definition, such as
 * the colon of `:size`, to its written name.
 */
export function withEngine(engine, source, { table, files, support, nameAt = (at) => at }, callback) {
  return withTempTree(async (root) => {
    copyInput(source, root, [...files, ...support]);
    const read = engine.reads ? files.filter((file) => engine.reads(path.join(root, file))) : files;
    const index = await engine.buildProjectIndexFromFiles(
      root,
      read.map((file) => path.join(root, file)),
      BUILD,
    );
    engine.checkEngine(index, read, source);
    const relative = (file) => path.relative(root, path.resolve(root, file)).split(path.sep).join("/");
    const indices = new Map(table.map((file, i) => [file, i]));
    const position = (file, value) => [indices.get(relative(file)) ?? -1, value.line, value.column];
    const modules = new Map();
    const definitions = new Map();
    function remember(def) {
      const p = nameAt(position(def.file, def.range.start), def.localName);
      definitions.set(positionKey(p), def);
      return p;
    }
    for (const mod of index.byFile.values()) {
      modules.set(indices.get(relative(mod.file)), mod);
      for (const def of mod.locals) remember(def);
    }
    function request([i, line, column]) {
      const mod = modules.get(i);
      return mod ? { file: mod.file, line, column } : undefined;
    }
    const contexts = new Map();
    let snapshot;
    let graph;
    const symbolGraph = () => (graph ??= engine.buildSymbolGraphDetailed(index, BUILD));
    return callback({
      async calls() {
        const { edges } = await symbolGraph();
        const endpoints = new Map();
        for (const [key, def] of definitions) endpoints.set(engine.symbolId(def), key.split(":").map(Number));
        return edges.flatMap(({ label, site, from, to }) => {
          if (label !== "calls" || !site) return [];
          const caller = endpoints.get(from);
          const callee = endpoints.get(to);
          return caller && callee ? [[position(site.file, site.range.start), caller, callee]] : [];
        });
      },
      /** Every definition that the engine lists or has answered with. */
      declared: () => [...definitions].map(([key, def]) => ({ at: key.split(":").map(Number), name: def.localName })),
      async definition(at) {
        const req = request(at);
        if (!req) return null;
        if (!contexts.has(req.file)) {
          // A file can be too deep for a tree on this side. The Rust engine answers without one.
          const context = await engine.ensureParsedContextForIndex(index, req.file).catch(() => undefined);
          contexts.set(req.file, context);
        }
        const result = await engine.goToDefinition(index, req, contexts.get(req.file));
        if (result.status !== "ok") return null;
        const place = remember(result.definition);
        return result.provenance?.confidence === "low" ? Object.assign(place, { isLikely: true }) : place;
      },
      async references(at) {
        const req = request(at);
        if (!req) return null;
        const result = await engine.findReferences(index, req, { maxReferences: 100_000 });
        if (result.status !== "ok") return null;
        return {
          target: remember(result.definition),
          isLikely: result.provenance?.confidence === "low",
          complete: result.referenceCoverage.state === "complete",
          sites: result.references.map(({ file, range }) =>
            nameAt(position(file, range.start), result.definition.localName),
          ),
        };
      },
      async rename(at, newName) {
        const def = definitions.get(positionKey(at));
        if (!def) return null;
        snapshot ??= {
          root,
          index,
          files: [...index.byFile.values()].map((mod) => mod.file),
          fileGraph: index.graph,
          symbolGraph: await symbolGraph(),
          analysis: engine.summarizeAnalysis({ index }),
        };
        try {
          const result = await engine.previewRenameInSnapshot(snapshot, {
            root,
            handle: engine.symbolId(def),
            newName,
            includeComments: false,
            includeStrings: false,
            includeFilenames: false,
            maxEdits: 10_000,
          });
          return renameOffer(result, position);
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("Symbol handle is stale or missing.")) return null;
          return { failed: true };
        }
      },
    });
  });
}

// This is not a user-visible safe preview. The product reports the candidate
// test cap as an unsafe site and can skip subsequent occurrence proofs.
// Retain the edits only when that cap is the sole reported obstacle.
export function renameOffer(result, position) {
  const site = result.unsafeSites[0];
  const safeApartFromTestLimit =
    !result.safe &&
    result.omittedCounts.candidateTests > 0 &&
    !result.omittedCounts.edits &&
    !result.conflicts.length &&
    result.unsafeSites.length === 1 &&
    site.reason === "limit_exceeded" &&
    site.provenance.reason === "Candidate test scan exceeded the response limit." &&
    (result.freshness.state === "fresh" || result.freshness.state === "refreshed");
  return {
    safe: result.safe,
    safeApartFromTestLimit,
    edits:
      result.safe || safeApartFromTestLimit
        ? result.edits.map(({ file, range, oldText, newText }) => ({
            start: position(file, range.start),
            end: position(file, range.end),
            before: oldText,
            after: newText,
          }))
        : [],
  };
}
