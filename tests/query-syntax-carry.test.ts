import { afterEach, describe, expect, it, vi } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildProjectIndex, buildSymbolGraphDetailed, findReferences, goToDefinition } from "../src/index.js";
import { createAgentSession, withRequestSession, type AgentSession } from "../src/agent/session.js";
import * as parsedCache from "../src/indexer/parsed-cache.js";
import type { DetailedSymbolGraph } from "../src/graphs/symbol-graph-detailed.js";
import {
  __querySyntaxCacheStatsForTests,
  __setQuerySyntaxCacheLimitsForTests,
  carryQuerySyntaxCache,
  ensureParsedContextForIndex,
} from "../src/indexer/parsed-cache.js";
import * as generationIdentity from "../src/indexer/file-generation-identity.js";
import * as indexerBuild from "../src/indexer/build-index.js";
import { getOrBuildScopeIndex } from "../src/indexer/navigation-local.js";
import { buildScopeIndexFromSource } from "../src/indexer/scope.js";
import { scopeIndexWithImports } from "../src/indexer/scope-rebinding.js";
import type { ImportBinding, ProjectIndex } from "../src/indexer/types.js";
import type { Binding, ScopeIndex } from "../src/indexer/scope-types.js";
import { CODEGRAPH_CONFIG_FILE } from "../src/config.js";
import { ProjectedSyntaxTree } from "../src/native/projected-tree.js";
import {
  __resetNativeTreeSitterBindingForTests,
  __setNativeTreeSitterBindingForTests,
} from "../src/native/tree-sitter-native.js";
import { loadBinding } from "../src/native/runtime.js";
import { CodeReviewSession } from "../src/session.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { RUST_ENGINE, useTypeScriptEngine } from "./helpers/engine.js";
import { runGit } from "./helpers/git.js";

type Site = { file: string; line: number; column: number };

const roots: string[] = [];
afterEach(async () => {
  __resetNativeTreeSitterBindingForTests();
  await Promise.all(roots.splice(0).map((root) => fsp.rm(root, { recursive: true, force: true })));
});

async function tempDir(prefix: string): Promise<string> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function slash(file: string): string {
  return file.replace(/\\/g, "/");
}

/** Query-time native parses, by source text; index builds use another native call. */
function countQueryParses(): string[] {
  const state = loadBinding();
  if (!state.loaded) throw new Error("Native addon required for query syntax carry tests");
  const originalParse = state.binding.parseSyntaxTree;
  if (!originalParse) throw new Error("Native syntax-tree parser required for query syntax carry tests");
  const sources: string[] = [];
  __setNativeTreeSitterBindingForTests({
    ...state,
    binding: {
      ...state.binding,
      parseSyntaxTree: (source, languageId) => {
        sources.push(source);
        return originalParse(source, languageId);
      },
    },
  });
  return sources;
}

function siteOf(file: string, source: string, line: number, needle: string, offset = 0): Site {
  const text = source.split("\n")[line - 1] ?? "";
  const at = text.indexOf(needle);
  if (at < 0) throw new Error(`Expected ${needle} on line ${line} of ${file}`);
  return { file, line, column: at + offset + 1 };
}

function normalizedGraph(graph: DetailedSymbolGraph) {
  return {
    nodes: [...graph.nodes.values()]
      .map((node) => ({ id: node.id, file: node.file, name: node.name, kind: node.kind }))
      .sort((left, right) => `${left.file}:${left.id}`.localeCompare(`${right.file}:${right.id}`)),
    edges: [...graph.edges]
      .map((edge) => ({ from: edge.from, to: edge.to, label: edge.label, line: edge.site?.range.start.line }))
      .sort((left, right) =>
        `${left.from}:${left.to}:${left.label}:${left.line}`.localeCompare(
          `${right.from}:${right.to}:${right.label}:${right.line}`,
        ),
      ),
  };
}

async function answers(index: ProjectIndex, gotos: readonly Site[], references: readonly Site[]) {
  const gotoAnswers = [];
  for (const site of gotos) gotoAnswers.push(await goToDefinition(index, site));
  const referenceAnswers = [];
  for (const site of references) referenceAnswers.push(await findReferences(index, site));
  return { gotoAnswers, referenceAnswers, graph: normalizedGraph(await buildSymbolGraphDetailed(index)) };
}

async function coldAnswers(root: string, gotos: readonly Site[], references: readonly Site[]) {
  return await answers(await buildProjectIndex(root, { cache: "off", keepParsed: false }), gotos, references);
}

async function refresh(session: AgentSession): Promise<ProjectIndex> {
  session.invalidate();
  return (await session.loadProject({ symbolGraph: "skip" })).index;
}

async function scopeOf(index: ProjectIndex, file: string): Promise<ScopeIndex> {
  const parsed = await ensureParsedContextForIndex(index, file);
  const mod = index.byFile.get(fileIdentityKey(file));
  if (!mod) throw new Error(`Expected an indexed module for ${file}`);
  return getOrBuildScopeIndex(index, file, parsed.source, parsed.sup, mod, parsed.tree);
}

/** A carried scope keeps the declaration ranges of the scope it copies; a rebuilt one has new ones. */
function sharesDeclarations(left: ScopeIndex, right: ScopeIndex): boolean {
  const leftDef = left.all.find((binding) => binding.def)?.def;
  const rightDef = right.all.find((binding) => binding.def)?.def;
  return !!leftDef && leftDef === rightDef;
}

/** Every binding of `scope`, earlier same-scope and grouped ones included, with the position of its import. */
function importPositions(scope: ScopeIndex, imports: readonly ImportBinding[]): string[] {
  const lines: string[] = [];
  const seen = new Set<Binding>();
  const visit = (binding: Binding | undefined, place: string): void => {
    if (!binding || seen.has(binding)) return;
    seen.add(binding);
    const position = binding.import ? String(imports.indexOf(binding.import)) : "-";
    lines.push(`${place}:${binding.name}:${binding.kind}:${binding.def?.start.index ?? ""}:${position}`);
    visit(binding.earlierSameScope, `${place}<`);
    for (const peer of binding.sameScopeFunctionBindings ?? []) visit(peer, `${place}~`);
  };
  scope.all.forEach((binding, position) => visit(binding, `all${position}`));
  scope.allScopes.forEach((entry, position) => {
    for (const [name, binding] of entry.map) visit(binding, `scope${position}.${name}`);
  });
  return lines;
}

describe("query syntax views across index generations", () => {
  // Without build-time trees, the carry alone decides whether a changed file's old view survives.
  it.each([
    ["disk", true],
    ["disk", false],
    ["memory", true],
    ["memory", false],
  ] as const)(
    "matches a cold index after edit, delete, rename, rename back, and restore (%s cache, keepParsed %s)",
    async (cache, keepParsed) => {
      const root = await tempDir(`cg-carry-sequence-${cache}-`);
      const cacheDir = await tempDir(`cg-carry-sequence-cache-${cache}-`);
      const lib = slash(path.join(root, "lib.ts"));
      const lib2 = slash(path.join(root, "lib2.ts"));
      const util = slash(path.join(root, "util.ts"));
      const main = slash(path.join(root, "main.ts"));
      const other = slash(path.join(root, "other.ts"));
      const libSource = [
        "export function greet(name: string) { return name; }",
        "export function farewell() { return 0; }",
        "export default function shout(name: string) { return name; }",
        "",
      ].join("\n");
      const utilSource = 'export function helper() { return "x"; }\n';
      // A default import's references come from scope bindings matched to the module's own import objects.
      const mainSource = [
        'import shout, { greet, farewell } from "./lib";',
        'import { helper } from "./util";',
        'export function run() { return greet(helper()) + farewell() + shout("!"); }',
        "",
      ].join("\n");
      await fsp.writeFile(lib, libSource, "utf8");
      await fsp.writeFile(util, utilSource, "utf8");
      await fsp.writeFile(main, mainSource, "utf8");
      await fsp.writeFile(other, "export const unrelated = 1;\n", "utf8");
      const gotos = [
        siteOf(main, mainSource, 3, "greet("),
        siteOf(main, mainSource, 3, "helper("),
        siteOf(main, mainSource, 3, "farewell("),
        siteOf(main, mainSource, 3, "shout("),
      ];
      const references = [
        siteOf(main, mainSource, 1, "greet"),
        siteOf(main, mainSource, 2, "helper"),
        siteOf(main, mainSource, 3, "run"),
        siteOf(main, mainSource, 1, "shout"),
      ];
      const session = createAgentSession({
        root,
        buildOptions: { cache, cacheDir, logLevel: "silent", keepParsed },
        freshness: { policy: "manual" },
      });
      let index = (await session.loadProject({ symbolGraph: "skip" })).index;
      const initial = await answers(index, gotos, references);
      expect(initial).toEqual(await coldAnswers(root, gotos, references));
      const shout = initial.referenceAnswers[3];
      if (shout?.status !== "ok") throw new Error("Expected references of the default export");
      expect(shout.references.some((ref) => ref.file === main && ref.range.start.line === 3)).toBe(true);

      // An unrelated edit reuses every other tree and scope.
      const parses = countQueryParses();
      await fsp.writeFile(other, "export const unrelated = 2;\n", "utf8");
      const mainScope = await scopeOf(index, main);
      index = await refresh(session);
      parses.length = 0;
      const afterUnrelatedEdit = await answers(index, gotos, references);
      expect(parses.filter((source) => !source.includes("unrelated"))).toEqual([]);
      expect(sharesDeclarations(mainScope, await scopeOf(index, main))).toBe(true);
      expect(afterUnrelatedEdit).toEqual(await coldAnswers(root, gotos, references));

      // The consumer's edit keeps its length and lines, so only its content signature tells the old tree apart.
      const swappedMainSource = mainSource.replace("greet(helper()) + farewell()", "farewell() + greet(helper())");
      const steps: Array<[string, () => Promise<void>]> = [
        [
          "edit",
          async () => {
            await fsp.writeFile(
              lib,
              `// moved\n${libSource.replace("return name;", "return name.trim();")}export const added = 1;\n`,
              "utf8",
            );
            await fsp.writeFile(main, swappedMainSource, "utf8");
          },
        ],
        ["delete", () => fsp.unlink(util)],
        ["rename", () => fsp.rename(lib, lib2)],
        ["rename back", () => fsp.rename(lib2, lib)],
        [
          "restore",
          async () => {
            await fsp.writeFile(lib, libSource, "utf8");
            await fsp.writeFile(util, utilSource, "utf8");
            await fsp.writeFile(main, mainSource, "utf8");
          },
        ],
      ];
      for (const [step, change] of steps) {
        await change();
        index = await refresh(session);
        expect(await answers(index, gotos, references), step).toEqual(await coldAnswers(root, gotos, references));
      }
      expect(await answers(index, gotos, references)).toEqual(afterUnrelatedEdit);
    },
  );

  it("rebuilds the scope of a file whose star-expanded imports changed while its own source did not", async () => {
    const root = await tempDir("cg-carry-python-star-");
    const cacheDir = await tempDir("cg-carry-python-star-cache-");
    const consumer = slash(path.join(root, "consumer.py"));
    const provider = slash(path.join(root, "provider.py"));
    const consumerSource = "from provider import *\n\n\ndef run():\n    return helper()\n";
    await fsp.writeFile(consumer, consumerSource, "utf8");
    await fsp.writeFile(provider, "def helper():\n    return 1\n", "utf8");
    const use = siteOf(consumer, consumerSource, 5, "helper");
    // Without build-time trees, the consumer's view comes from the carried cache, not from its re-extraction.
    const session = createAgentSession({
      root,
      buildOptions: { cache: "disk", cacheDir, logLevel: "silent", keepParsed: false },
      freshness: { policy: "manual" },
    });
    let index = (await session.loadProject({ symbolGraph: "skip" })).index;
    const before = await goToDefinition(index, use);
    expect(before.status === "ok" && before.definition.file).toBe(provider);
    const consumerScope = await scopeOf(index, consumer);
    const moduleIdentity = generationIdentity.fileGenerationIdentity(index, consumer, "module");
    const syntaxIdentity = generationIdentity.fileGenerationIdentity(index, consumer, "syntax");

    // The provider renames its only export: the consumer's expanded import list keeps its length but binds another name.
    await fsp.writeFile(provider, "def helper2():\n    return 1\n", "utf8");
    const parses = countQueryParses();
    index = await refresh(session);
    expect(generationIdentity.fileGenerationIdentity(index, consumer, "syntax")).toBe(syntaxIdentity);
    expect(generationIdentity.fileGenerationIdentity(index, consumer, "module")).not.toBe(moduleIdentity);
    const after = await goToDefinition(index, use);
    expect(parses.filter((source) => source.includes("def run"))).toEqual([]);
    expect(sharesDeclarations(consumerScope, await scopeOf(index, consumer))).toBe(false);
    expect(after).toEqual(await goToDefinition(await buildProjectIndex(root, { cache: "off" }), use));
    expect(after.status).not.toBe("ok");

    // Renaming it back restores the earlier module identity, and the cold answer.
    await fsp.writeFile(provider, "def helper():\n    return 1\n", "utf8");
    index = await refresh(session);
    expect(generationIdentity.fileGenerationIdentity(index, consumer, "module")).toBe(moduleIdentity);
    expect(await goToDefinition(index, use)).toEqual(before);
  });

  it("rebuilds every C# scope after a global using changes and keeps them after other C# edits", async () => {
    const root = await tempDir("cg-carry-csharp-global-");
    const cacheDir = await tempDir("cg-carry-csharp-global-cache-");
    const globals = slash(path.join(root, "GlobalUsings.cs"));
    const library = slash(path.join(root, "Lib.cs"));
    const consumer = slash(path.join(root, "Use.cs"));
    const consumerSource = [
      "namespace App;",
      "class Consumer",
      "{",
      "    Alias Make() => new Alias();",
      "    Lib.Other MakeOther() => new Lib.Other();",
      "}",
      "",
    ].join("\n");
    await fsp.writeFile(path.join(root, "App.csproj"), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n', "utf8");
    await fsp.writeFile(globals, "global using Alias = Lib.Target;\n", "utf8");
    await fsp.writeFile(library, "namespace Lib;\npublic class Target { }\npublic class Other { }\n", "utf8");
    await fsp.writeFile(consumer, consumerSource, "utf8");
    const use = siteOf(consumer, consumerSource, 4, "new Alias", 4);
    const session = createAgentSession({
      root,
      buildOptions: { cache: "disk", cacheDir, logLevel: "silent", keepParsed: false },
      freshness: { policy: "manual" },
    });
    let index = (await session.loadProject({ symbolGraph: "skip" })).index;
    const before = await goToDefinition(index, use);
    expect(before.status === "ok" && before.definition.file).toBe(library);

    // A C# edit that leaves every global using alone keeps the consumer's scope.
    let consumerScope = await scopeOf(index, consumer);
    await fsp.writeFile(library, "namespace Lib;\npublic class Target { }\npublic class Other { int x; }\n", "utf8");
    index = await refresh(session);
    const kept = await scopeOf(index, consumer);
    expect(sharesDeclarations(consumerScope, kept)).toBe(true);
    expect(await goToDefinition(index, use)).toEqual(before);

    // Renaming the alias changes the global-using view of every C# file, though no other C# source changed.
    consumerScope = kept;
    const moduleIdentity = generationIdentity.fileGenerationIdentity(index, consumer, "module");
    await fsp.writeFile(globals, "global using Renamed = Lib.Target;\n", "utf8");
    const parses = countQueryParses();
    index = await refresh(session);
    expect(generationIdentity.fileGenerationIdentity(index, consumer, "module")).not.toBe(moduleIdentity);
    const after = await goToDefinition(index, use);
    expect(parses.filter((source) => source.includes("class Consumer"))).toEqual([]);
    expect(sharesDeclarations(consumerScope, await scopeOf(index, consumer))).toBe(false);
    expect(after).toEqual(await goToDefinition(await buildProjectIndex(root, { cache: "off" }), use));
    expect(after.status).not.toBe("ok");
  });

  it("keeps rejecting changed source that a carried fingerprint already covers", async () => {
    useTypeScriptEngine("query syntax cache");
    const root = await tempDir("cg-carry-stale-");
    const cacheDir = await tempDir("cg-carry-stale-cache-");
    const lib = slash(path.join(root, "lib.ts"));
    const main = slash(path.join(root, "main.ts"));
    const other = slash(path.join(root, "other.ts"));
    const mainSource = 'import { greet, other } from "./lib";\nexport function run() { return greet(); }\n';
    const editedSource = mainSource.replace("return greet()", "return other()");
    await fsp.writeFile(lib, "export function greet() { return 1; }\nexport function other() { return 2; }\n", "utf8");
    await fsp.writeFile(main, mainSource, "utf8");
    await fsp.writeFile(other, "export const unrelated = 1;\n", "utf8");
    const use = siteOf(main, mainSource, 2, "greet");
    const session = createAgentSession({
      root,
      buildOptions: { cache: "disk", cacheDir, logLevel: "silent", keepParsed: false },
      freshness: { policy: "manual" },
    });
    let index = (await session.loadProject({ symbolGraph: "skip" })).index;
    expect((await goToDefinition(index, use)).status).toBe("ok");
    await fsp.writeFile(other, "export const unrelated = 2;\n", "utf8");
    index = await refresh(session);
    expect(__querySyntaxCacheStatsForTests(index).sourceIdentityEntries).toBeGreaterThan(0);

    const original = await fsp.stat(main);
    await fsp.writeFile(main, editedSource, "utf8");
    await fsp.utimes(main, original.atimeMs / 1000, original.mtimeMs / 1000);
    __setQuerySyntaxCacheLimitsForTests(index, { compactBytes: 0, liveBytes: 0 });
    await expect(goToDefinition(index, use)).rejects.toMatchObject({ name: "StaleQuerySourceError" });
  });

  it("charges carried views to the new index in their previous order and leaves the old index its own", async () => {
    const root = await tempDir("cg-carry-budget-");
    const cacheDir = await tempDir("cg-carry-budget-cache-");
    const files = ["first", "second", "third"].map((name) => slash(path.join(root, `${name}.ts`)));
    const other = slash(path.join(root, "other.ts"));
    for (const [position, file] of files.entries()) {
      await fsp.writeFile(file, `export function value${position}() { return ${position}; }\n`, "utf8");
    }
    await fsp.writeFile(other, "export const unrelated = 1;\n", "utf8");
    const session = createAgentSession({
      root,
      buildOptions: { cache: "disk", cacheDir, logLevel: "silent", keepParsed: false },
      freshness: { policy: "manual" },
    });
    const previous = (await session.loadProject({ symbolGraph: "skip" })).index;
    const trees = [];
    for (const file of files) {
      await scopeOf(previous, file);
      trees.push((await ensureParsedContextForIndex(previous, file)).tree);
    }
    const before = __querySyntaxCacheStatsForTests(previous);
    expect(before).toMatchObject({ entries: 3, liveEntries: 3, compactEntries: 3 });

    await fsp.writeFile(other, "export const unrelated = 2;\n", "utf8");
    const next = await refresh(session);
    // Queries still running on the previous index keep its views.
    expect(__querySyntaxCacheStatsForTests(previous)).toMatchObject({
      entries: 3,
      compactBytes: before.compactBytes,
      liveBytes: before.liveBytes,
    });
    expect(previous.scopeCache.size).toBe(3);
    const carried = __querySyntaxCacheStatsForTests(next);
    expect(carried).toMatchObject({
      entries: 3,
      liveEntries: 3,
      compactBytes: before.compactBytes,
      liveBytes: before.liveBytes,
      carriedScopeEntries: 3,
      sourceIdentityEntries: before.sourceIdentityEntries,
    });

    // The live budget evicts the least recently used carried view first; its compact columns still avoid a parse.
    const parses = countQueryParses();
    __setQuerySyntaxCacheLimitsForTests(next, { liveBytes: carried.liveBytes - 1 });
    expect(__querySyntaxCacheStatsForTests(next)).toMatchObject({ liveEntries: 2, carriedScopeEntries: 2 });
    const third = await ensureParsedContextForIndex(next, files[2]!);
    const first = await ensureParsedContextForIndex(next, files[0]!);
    expect(third.tree).toBe(trees[2]);
    expect(first.tree).not.toBe(trees[0]);
    if (!(first.tree instanceof ProjectedSyntaxTree) || !(trees[0] instanceof ProjectedSyntaxTree)) {
      throw new Error("Expected native projected syntax trees");
    }
    expect(first.tree.columns).toBe(trees[0].columns);
    expect(parses).toEqual([]);
  });

  it("carries a view without a scope as compact data, which rebuilds its tree without a parse", async () => {
    const root = await tempDir("cg-carry-compact-only-");
    const cacheDir = await tempDir("cg-carry-compact-only-cache-");
    const main = slash(path.join(root, "main.ts"));
    const other = slash(path.join(root, "other.ts"));
    await fsp.writeFile(main, "export function run() { return 1; }\n", "utf8");
    await fsp.writeFile(other, "export const unrelated = 1;\n", "utf8");
    const session = createAgentSession({
      root,
      buildOptions: { cache: "disk", cacheDir, logLevel: "silent", keepParsed: false },
      freshness: { policy: "manual" },
    });
    const previous = (await session.loadProject({ symbolGraph: "skip" })).index;
    const previousTree = (await ensureParsedContextForIndex(previous, main)).tree;
    await fsp.writeFile(other, "export const unrelated = 2;\n", "utf8");
    const next = await refresh(session);
    expect(__querySyntaxCacheStatsForTests(next)).toMatchObject({ entries: 1, compactEntries: 1, liveEntries: 0 });
    const parses = countQueryParses();
    const tree = (await ensureParsedContextForIndex(next, main)).tree;
    if (!(tree instanceof ProjectedSyntaxTree) || !(previousTree instanceof ProjectedSyntaxTree)) {
      throw new Error("Expected native projected syntax trees");
    }
    expect(tree).not.toBe(previousTree);
    expect(tree.columns).toBe(previousTree.columns);
    expect(parses).toEqual([]);
  });

  it("keeps the views taken at invalidate, build-time trees included, within the old index's budgets", async () => {
    useTypeScriptEngine("query syntax cache");
    const root = await tempDir("cg-carry-detach-budget-");
    const cacheDir = await tempDir("cg-carry-detach-budget-cache-");
    const files = ["first", "second", "third"].map((name) => slash(path.join(root, `${name}.ts`)));
    const other = slash(path.join(root, "other.ts"));
    for (const [position, file] of files.entries()) {
      await fsp.writeFile(file, `export function value${position}() { return ${position}; }\n`, "utf8");
    }
    await fsp.writeFile(other, "export const unrelated = 1;\n", "utf8");
    const session = createAgentSession({
      root,
      buildOptions: { cache: "disk", cacheDir, logLevel: "silent", keepParsed: true },
      freshness: { policy: "manual" },
    });
    const previous = (await session.loadProject({ symbolGraph: "skip" })).index;
    expect(files.every((file) => previous.parsed?.has(fileIdentityKey(file)))).toBe(true);
    __setQuerySyntaxCacheLimitsForTests(previous, { entries: 2 });
    await fsp.writeFile(other, "export const unrelated = 2;\n", "utf8");
    const next = await refresh(session);
    // The two most recently retained trees stay; the edited file's tree does not carry.
    const kept = [...(previous.parsed?.keys() ?? [])].slice(-2).filter((fileKey) => fileKey !== fileIdentityKey(other));
    expect(kept.length).toBeGreaterThan(0);
    expect(__querySyntaxCacheStatsForTests(next).entries).toBe(kept.length);
  });

  it("carries nothing between unrelated indexes or into the same index", async () => {
    const root = await tempDir("cg-carry-unrelated-");
    const otherRoot = await tempDir("cg-carry-unrelated-other-");
    const file = slash(path.join(root, "main.ts"));
    await fsp.writeFile(file, "export function run() { return 1; }\n", "utf8");
    await fsp.writeFile(path.join(otherRoot, "main.ts"), "export function run() { return 1; }\n", "utf8");
    const index = await buildProjectIndex(root, { cache: "off", keepParsed: false });
    await ensureParsedContextForIndex(index, file);
    carryQuerySyntaxCache(index, index);
    expect(__querySyntaxCacheStatsForTests(index).entries).toBe(1);
    const unrelated = await buildProjectIndex(otherRoot, { cache: "off", keepParsed: false });
    carryQuerySyntaxCache(index, unrelated);
    expect(__querySyntaxCacheStatsForTests(unrelated).entries).toBe(0);
    expect(__querySyntaxCacheStatsForTests(index).entries).toBe(1);
  });

  it("reuses unchanged trees after a library session refresh", async () => {
    const root = await tempDir("cg-carry-review-session-");
    const lib = slash(path.join(root, "lib.ts"));
    const main = slash(path.join(root, "main.ts"));
    const other = slash(path.join(root, "other.ts"));
    const mainSource = 'import { greet } from "./lib";\nexport const call = () => greet("ok");\n';
    await fsp.writeFile(lib, "export function greet(name: string) { return name; }\n", "utf8");
    await fsp.writeFile(main, mainSource, "utf8");
    await fsp.writeFile(other, "export const unrelated = 1;\n", "utf8");
    const session = new CodeReviewSession({ root, buildOptions: { cache: "memory", logLevel: "silent" } });
    await session.init();
    const use = siteOf(main, mainSource, 2, "greet");
    const before = await session.goToDefinition(use);
    expect(before.status === "ok" && before.definition.file).toBe(lib);
    await fsp.writeFile(other, "export const unrelated = 2;\n", "utf8");
    const parses = countQueryParses();
    await session.refresh();
    expect(await session.goToDefinition(use)).toEqual(before);
    expect(parses).toEqual([]);
  });

  it("carries views from an index that a no-change build restored from its snapshot", async () => {
    const root = await tempDir("cg-carry-git-snapshot-");
    const cacheDir = await tempDir("cg-carry-git-snapshot-cache-");
    const lib = slash(path.join(root, "lib.ts"));
    const main = slash(path.join(root, "main.ts"));
    const other = slash(path.join(root, "other.ts"));
    const mainSource = 'import { greet } from "./lib";\nexport const call = () => greet("ok");\n';
    await fsp.writeFile(lib, "export function greet(name: string) { return name; }\n", "utf8");
    await fsp.writeFile(main, mainSource, "utf8");
    await fsp.writeFile(other, "export const unrelated = 1;\n", "utf8");
    runGit(root, ["init"]);
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-m", "fixture"]);
    const buildOptions = { cache: "disk" as const, cacheDir, logLevel: "silent" as const };
    await createAgentSession({ root, buildOptions, freshness: { policy: "manual" } }).loadProject({
      symbolGraph: "skip",
    });
    // A second session finds nothing changed: its first index comes from the snapshot, without content hashes.
    const session = createAgentSession({ root, buildOptions, freshness: { policy: "manual" } });
    let index = (await session.loadProject({ symbolGraph: "skip" })).index;
    expect(index.manifestSignaturesFresh).toBe(false);
    const use = siteOf(main, mainSource, 2, "greet");
    const before = await goToDefinition(index, use);
    expect(before.status === "ok" && before.definition.file).toBe(lib);
    await fsp.writeFile(other, "export const unrelated = 2;\n", "utf8");
    const parses = countQueryParses();
    index = await refresh(session);
    expect(await goToDefinition(index, use)).toEqual(before);
    expect(parses).toEqual([]);
  });

  it("proves a CRLF checkout by the LF blob that Git records for it", async () => {
    const root = await tempDir("cg-carry-crlf-");
    const cacheDir = await tempDir("cg-carry-crlf-cache-");
    const lib = slash(path.join(root, "lib.ts"));
    const main = slash(path.join(root, "main.ts"));
    const other = slash(path.join(root, "other.ts"));
    const mainSource = 'import { greet } from "./lib";\r\nexport const call = () => greet("ok");\r\n';
    await fsp.writeFile(lib, "export function greet(name: string) {\r\n  return name;\r\n}\r\n", "utf8");
    await fsp.writeFile(main, mainSource, "utf8");
    await fsp.writeFile(other, "export const unrelated = 1;\r\n", "utf8");
    runGit(root, ["init"]);
    runGit(root, ["config", "core.autocrlf", "true"]);
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-m", "fixture"]);
    const session = createAgentSession({
      root,
      buildOptions: { cache: "disk", cacheDir, logLevel: "silent", keepParsed: false },
      freshness: { policy: "manual" },
    });
    let index = (await session.loadProject({ symbolGraph: "skip" })).index;
    expect(index.manifestEntries?.get(main)?.gitSig).toBeDefined();
    const use = siteOf(main, mainSource, 2, "greet");
    const before = await goToDefinition(index, use);
    expect(before.status === "ok" && before.definition.file).toBe(lib);
    await fsp.writeFile(other, "export const unrelated = 2;\r\n", "utf8");
    const parses = countQueryParses();
    index = await refresh(session);
    expect(await goToDefinition(index, use)).toEqual(before);
    expect(parses).toEqual([]);
  });

  // Mixed line breaks: the unseen edit moves a carriage return to the next line, which keeps the size and the LF text
  // that Git hashes, so only the exact bytes can prove a read.
  it("reparses a file with mixed line breaks whose carriage return moved, after the file is restored", async () => {
    const root = await tempDir("cg-carry-cr-move-");
    const cacheDir = await tempDir("cg-carry-cr-move-cache-");
    const lib = slash(path.join(root, "lib.ts"));
    const main = slash(path.join(root, "main.ts"));
    const libSource =
      "export function helper() { return 1; }\r\nexport const k = helper();\nexport const j = k + 1;\r\n";
    const movedSource =
      "export function helper() { return 1; }\nexport const k = helper();\r\nexport const j = k + 1;\r\n";
    const mainSource = 'import { helper } from "./lib";\nexport const v = helper();\n';
    await fsp.writeFile(lib, libSource, "utf8");
    await fsp.writeFile(main, mainSource, "utf8");
    runGit(root, ["init"]);
    runGit(root, ["config", "core.autocrlf", "true"]);
    runGit(root, ["config", "core.safecrlf", "false"]);
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-m", "fixture"]);
    const session = createAgentSession({
      root,
      buildOptions: { cache: "disk", cacheDir, logLevel: "silent", keepParsed: false },
      freshness: { policy: "manual" },
    });
    let index = (await session.loadProject({ symbolGraph: "skip" })).index;
    await fsp.writeFile(lib, movedSource, "utf8");
    const read = ensureParsedContextForIndex(index, lib);
    if (RUST_ENGINE) await expect(read).rejects.toMatchObject({ name: "StaleQuerySourceError" });
    else await read;
    await fsp.writeFile(lib, libSource, "utf8");
    index = await refresh(session);
    const gotos = [siteOf(lib, libSource, 2, "helper("), siteOf(main, mainSource, 2, "helper(")];
    const references = [siteOf(lib, libSource, 2, "k ="), siteOf(lib, libSource, 1, "helper")];
    expect(await answers(index, gotos, references)).toEqual(await coldAnswers(root, gotos, references));
  });

  it("keeps no views for a next build of a request session", async () => {
    const root = await tempDir("cg-carry-request-");
    const main = slash(path.join(root, "main.ts"));
    const mainSource = 'import { greet } from "./lib";\nexport const call = () => greet("ok");\n';
    await fsp.writeFile(path.join(root, "lib.ts"), "export function greet(name: string) { return name; }\n", "utf8");
    await fsp.writeFile(main, mainSource, "utf8");
    const detach = vi.spyOn(parsedCache, "detachQuerySyntaxViews");
    try {
      const answer = await withRequestSession(
        { root, buildOptions: { cache: "off", logLevel: "silent" } },
        async (session) =>
          await goToDefinition(
            (await session.loadProject({ symbolGraph: "skip" })).index,
            siteOf(main, mainSource, 2, "greet("),
          ),
      );
      expect(answer.status).toBe("ok");
      expect(detach).not.toHaveBeenCalled();
    } finally {
      detach.mockRestore();
    }
  });

  // An edit that the session never saw, a query that parsed it, and a revert before the refresh: the next generation
  // matches the reverted file, so only checking each read against the index keeps the other source's tree out. In
  // `eol` mode the edit only converts the lines to CRLF, which Git records as the same blob of another size.
  it.each(["git", "plain", "eol"] as const)(
    "drops a view parsed from source that differed from the index, after the file is restored (%s)",
    async (mode) => {
      const root = await tempDir(`cg-carry-skew-${mode}-`);
      const cacheDir = await tempDir(`cg-carry-skew-cache-${mode}-`);
      const lib = slash(path.join(root, "lib.ts"));
      const main = slash(path.join(root, "main.ts"));
      const keep = slash(path.join(root, "keep.ts"));
      const mainSource = 'import { helper } from "./lib";\nexport const v = helper();\n';
      const editedSource =
        mode === "eol"
          ? mainSource.replaceAll("\n", "\r\n")
          : 'import { other } from "./lib";\nexport const v = other();\nexport const w = 1;\n';
      await fsp.writeFile(
        lib,
        "export function helper() { return 1; }\nexport function other() { return 2; }\n",
        "utf8",
      );
      await fsp.writeFile(main, mainSource, "utf8");
      await fsp.writeFile(keep, "export const k = 1;\n", "utf8");
      if (mode !== "plain") {
        runGit(root, ["init"]);
        if (mode === "eol") runGit(root, ["config", "core.autocrlf", "true"]);
        runGit(root, ["add", "-A"]);
        runGit(root, ["commit", "-m", "fixture"]);
      }
      const gotos = [siteOf(main, mainSource, 1, "helper"), siteOf(main, mainSource, 2, "helper(")];
      const references = [siteOf(main, mainSource, 1, "helper"), siteOf(main, mainSource, 2, "v =")];
      const session = createAgentSession({
        root,
        buildOptions: { cache: "disk", cacheDir, logLevel: "silent", keepParsed: false },
        freshness: { policy: "manual" },
      });
      let index = (await session.loadProject({ symbolGraph: "skip" })).index;
      await fsp.writeFile(main, editedSource, "utf8");
      await goToDefinition(index, siteOf(main, editedSource, 2, mode === "eol" ? "helper(" : "other("));
      if (mode === "git") runGit(root, ["checkout", "--", "main.ts"]);
      else await fsp.writeFile(main, mainSource, "utf8");
      index = await refresh(session);
      expect(await answers(index, gotos, references)).toEqual(await coldAnswers(root, gotos, references));

      // Nor does it come back in a later generation.
      await fsp.writeFile(keep, "export const k = 2;\n", "utf8");
      index = await refresh(session);
      expect(await answers(index, gotos, references)).toEqual(await coldAnswers(root, gotos, references));
    },
  );

  it("does not carry a source fingerprint that a read found stale, after the file is restored", async () => {
    const root = await tempDir("cg-carry-stale-flag-");
    const cacheDir = await tempDir("cg-carry-stale-flag-cache-");
    const main = slash(path.join(root, "main.ts"));
    const mainSource = 'import { helper } from "./lib";\nexport const v = helper();\n';
    await fsp.writeFile(path.join(root, "lib.ts"), "export function helper() { return 1; }\n", "utf8");
    await fsp.writeFile(main, mainSource, "utf8");
    await fsp.writeFile(path.join(root, "keep.ts"), "export const k = 1;\n", "utf8");
    const gotos = [siteOf(main, mainSource, 2, "helper(")];
    const references = [siteOf(main, mainSource, 1, "helper")];
    const session = createAgentSession({
      root,
      buildOptions: { cache: "disk", cacheDir, logLevel: "silent", keepParsed: false },
      freshness: { policy: "manual" },
    });
    let index = (await session.loadProject({ symbolGraph: "skip" })).index;
    expect(await answers(index, gotos, references)).toEqual(await coldAnswers(root, gotos, references));
    await fsp.writeFile(main, `${mainSource}export const w = 22;\n`, "utf8");
    __setQuerySyntaxCacheLimitsForTests(index, { compactBytes: 0, liveBytes: 0 });
    const stale = RUST_ENGINE ? ensureParsedContextForIndex(index, main) : goToDefinition(index, gotos[0]!);
    await expect(stale).rejects.toMatchObject({ name: "StaleQuerySourceError" });
    await fsp.writeFile(main, mainSource, "utf8");
    index = await refresh(session);
    expect(await answers(index, gotos, references)).toEqual(await coldAnswers(root, gotos, references));
  });

  // The module's path spelling is part of the identity: callable identities embed it.
  it("reparses a module renamed only in letter case (memory cache)", async () => {
    const root = await tempDir("cg-carry-case-rename-");
    const upper = slash(path.join(root, "Lib.ts"));
    const lower = slash(path.join(root, "lib.ts"));
    const parking = slash(path.join(root, "parking.ts"));
    const main = slash(path.join(root, "main.ts"));
    const libSource = "export function f(a: number) { return a; }\nexport function f2() { return f(1); }\n";
    const mainSource = 'import { f } from "./Lib";\nexport const v = f(1);\n';
    await fsp.writeFile(upper, libSource, "utf8");
    await fsp.writeFile(main, mainSource, "utf8");
    await fsp.writeFile(path.join(root, "other.ts"), "export const o = 1;\n", "utf8");
    const sites = (libFile: string) => ({
      gotos: [siteOf(main, mainSource, 2, "f("), siteOf(libFile, libSource, 2, "f(1)")],
      references: [siteOf(libFile, libSource, 1, "f("), siteOf(main, mainSource, 1, "f ")],
    });
    const session = createAgentSession({
      root,
      buildOptions: { cache: "memory", logLevel: "silent", keepParsed: false },
      freshness: { policy: "manual" },
    });
    let index = (await session.loadProject({ symbolGraph: "skip" })).index;
    let current = sites(upper);
    expect(await answers(index, current.gotos, current.references)).toEqual(
      await coldAnswers(root, current.gotos, current.references),
    );
    for (const [from, to] of [
      [upper, lower],
      [lower, upper],
    ] as const) {
      // Through another name, so that a case-insensitive file system renames the file too.
      await fsp.rename(from, parking);
      await fsp.rename(parking, to);
      index = await refresh(session);
      current = sites(to);
      expect(await answers(index, current.gotos, current.references)).toEqual(
        await coldAnswers(root, current.gotos, current.references),
      );
    }
  });

  it("reparses a file whose extension now maps to another language", async () => {
    const root = await tempDir("cg-carry-language-");
    const cacheDir = await tempDir("cg-carry-language-cache-");
    const mapped = slash(path.join(root, "a.foo"));
    const consumer = slash(path.join(root, "b.ts"));
    const mappedSource = "export function x() { return 1; }\nexport const y = x();\n";
    const consumerSource = 'import { x } from "./a.foo";\nexport const z = x();\n';
    const mapExtension = (language: string) =>
      fsp.writeFile(
        path.join(root, CODEGRAPH_CONFIG_FILE),
        JSON.stringify({ languages: { extensions: { ".foo": language } } }),
        "utf8",
      );
    await mapExtension("ts");
    await fsp.writeFile(mapped, mappedSource, "utf8");
    await fsp.writeFile(consumer, consumerSource, "utf8");
    const gotos = [siteOf(mapped, mappedSource, 2, "x("), siteOf(consumer, consumerSource, 2, "x(")];
    const references = [siteOf(mapped, mappedSource, 1, "x("), siteOf(consumer, consumerSource, 1, "x ")];
    const cold = async (language: string) =>
      await answers(
        await buildProjectIndex(root, { cache: "off", keepParsed: false, languageExtensions: { ".foo": language } }),
        gotos,
        references,
      );
    const session = createAgentSession({
      root,
      buildOptions: { cache: "disk", cacheDir, logLevel: "silent", keepParsed: false },
      freshness: { policy: "manual" },
    });
    let index = (await session.loadProject({ symbolGraph: "skip" })).index;
    expect(await answers(index, gotos, references)).toEqual(await cold("ts"));
    for (const language of ["python", "ts"]) {
      await mapExtension(language);
      index = await refresh(session);
      expect(await answers(index, gotos, references), language).toEqual(await cold(language));
    }
  });

  it("rebinds earlier same-scope import bindings of a carried scope to the new imports", async () => {
    const root = await tempDir("cg-carry-rebind-");
    const main = slash(path.join(root, "main.py"));
    // The later `def helper` keeps the import it redeclares as its earlier same-scope binding.
    const mainSource = "from lib import helper\n\ndef run():\n    return helper()\n\ndef helper():\n    return 2\n";
    await fsp.writeFile(path.join(root, "lib.py"), "def helper():\n    return 1\n", "utf8");
    await fsp.writeFile(main, mainSource, "utf8");
    const index = await buildProjectIndex(root, { cache: "off", keepParsed: false });
    const parsed = await ensureParsedContextForIndex(index, main);
    const mod = index.byFile.get(fileIdentityKey(main));
    if (!mod) throw new Error("Expected an indexed module for main.py");
    const scopeWith = (imports: readonly ImportBinding[]) =>
      buildScopeIndexFromSource(main, parsed.source, parsed.sup, [...imports], {
        tree: parsed.tree,
        locals: mod.locals,
        parseErrorRanges: mod.parseErrorRanges,
      });
    const previousImports = mod.imports;
    const nextImports = previousImports.map((binding) => ({ ...binding }));
    const replacements = new Map(previousImports.map((binding, position) => [binding, nextImports[position]!]));
    const copy = scopeIndexWithImports(scopeWith(previousImports), replacements);
    if (!copy) throw new Error("Expected a scope rebound to the new imports");
    expect(copy.all.some((binding) => binding.earlierSameScope?.import === nextImports[0])).toBe(true);
    expect(importPositions(copy, nextImports)).toEqual(importPositions(scopeWith(nextImports), nextImports));
  });

  it("builds the next index and carries nothing when the view handoff fails", async () => {
    useTypeScriptEngine("query syntax cache");
    const root = await tempDir("cg-carry-guard-");
    const cacheDir = await tempDir("cg-carry-guard-cache-");
    const lib = slash(path.join(root, "lib.ts"));
    const main = slash(path.join(root, "main.ts"));
    const other = slash(path.join(root, "other.ts"));
    const mainSource = 'import { greet, wave } from "./lib";\nexport const call = () => greet("ok") + wave();\n';
    await fsp.writeFile(lib, "export function greet(name: string) { return name; }\nexport const wave = () => 1;\n");
    await fsp.writeFile(main, mainSource, "utf8");
    await fsp.writeFile(other, "export const unrelated = 1;\n", "utf8");
    const gotos = [siteOf(main, mainSource, 2, "greet("), siteOf(main, mainSource, 2, "wave(")];
    const references = [siteOf(main, mainSource, 1, "greet")];
    const session = createAgentSession({
      root,
      buildOptions: { cache: "disk", cacheDir, logLevel: "silent", keepParsed: false },
      freshness: { policy: "manual" },
    });
    let index = (await session.loadProject({ symbolGraph: "skip" })).index;
    await answers(index, gotos, references);
    const identity = generationIdentity.fileGenerationIdentity;

    // Taking the views at `invalidate` fails at once.
    await fsp.writeFile(other, "export const unrelated = 2;\n", "utf8");
    const detachFailure = vi.spyOn(generationIdentity, "fileGenerationIdentity").mockImplementation(() => {
      throw new Error("injected detach failure");
    });
    try {
      expect(() => session.invalidate()).not.toThrow();
    } finally {
      detachFailure.mockRestore();
    }
    index = (await session.loadProject({ symbolGraph: "skip" })).index;
    expect(__querySyntaxCacheStatsForTests(index)).toMatchObject({ entries: 0, sourceIdentityEntries: 0 });
    expect(await answers(index, gotos, references)).toEqual(await coldAnswers(root, gotos, references));

    // Handing them to the next index fails partway through its files.
    await fsp.writeFile(other, "export const unrelated = 3;\n", "utf8");
    session.invalidate();
    let calls = 0;
    const attachFailure = vi.spyOn(generationIdentity, "fileGenerationIdentity").mockImplementation((...args) => {
      calls += 1;
      if (calls > 1) throw new Error("injected attach failure");
      return identity(...args);
    });
    try {
      index = (await session.loadProject({ symbolGraph: "skip" })).index;
    } finally {
      attachFailure.mockRestore();
    }
    expect(calls).toBeGreaterThan(1);
    expect(__querySyntaxCacheStatsForTests(index)).toMatchObject({ entries: 0, sourceIdentityEntries: 0 });
    expect(await answers(index, gotos, references)).toEqual(await coldAnswers(root, gotos, references));
  });

  it("serves the refreshed index of a library session when the view handoff fails", async () => {
    useTypeScriptEngine("query syntax cache");
    const root = await tempDir("cg-carry-guard-review-");
    const lib = slash(path.join(root, "lib.ts"));
    const main = slash(path.join(root, "main.ts"));
    const other = slash(path.join(root, "other.ts"));
    const mainSource = 'import { greet } from "./lib";\nexport const call = () => greet("ok");\n';
    await fsp.writeFile(lib, "export function greet(name: string) { return name; }\n", "utf8");
    await fsp.writeFile(main, mainSource, "utf8");
    await fsp.writeFile(other, "export const unrelated = 1;\n", "utf8");
    const session = new CodeReviewSession({ root, buildOptions: { cache: "memory", logLevel: "silent" } });
    await session.init();
    const use = siteOf(main, mainSource, 2, "greet");
    const before = await session.goToDefinition(use);
    expect(before.status === "ok" && before.definition.file).toBe(lib);
    await fsp.writeFile(other, "export const unrelated = 2;\n", "utf8");
    const failure = vi.spyOn(generationIdentity, "fileGenerationIdentity").mockImplementation(() => {
      throw new Error("injected handoff failure");
    });
    try {
      await session.refresh();
    } finally {
      failure.mockRestore();
    }
    expect(session.getStatus()).toBe("ready");
    // Nothing was carried, so the refreshed index parses the file again.
    const parses = countQueryParses();
    expect(await session.goToDefinition(use)).toEqual(before);
    expect(parses.some((source) => source.includes('greet("ok")'))).toBe(true);
  });

  it("leaves the views to the next build that serves the session, not to one that invalidate detached", async () => {
    const root = await tempDir("cg-carry-detached-");
    const cacheDir = await tempDir("cg-carry-detached-cache-");
    const lib = slash(path.join(root, "lib.ts"));
    const main = slash(path.join(root, "main.ts"));
    const other = slash(path.join(root, "other.ts"));
    const mainSource = 'import { greet } from "./lib";\nexport const call = () => greet("ok");\n';
    await fsp.writeFile(lib, "export function greet(name: string) { return name; }\n", "utf8");
    await fsp.writeFile(main, mainSource, "utf8");
    await fsp.writeFile(other, "export const unrelated = 1;\n", "utf8");
    const gotos = [siteOf(main, mainSource, 2, "greet(")];
    const references = [siteOf(main, mainSource, 1, "greet")];
    const session = createAgentSession({
      root,
      buildOptions: { cache: "disk", cacheDir, logLevel: "silent", keepParsed: false },
      freshness: { policy: "manual" },
    });
    await answers((await session.loadProject({ symbolGraph: "skip" })).index, gotos, references);
    await fsp.writeFile(other, "export const unrelated = 2;\n", "utf8");
    session.invalidate();

    // Another invalidate arrives while the next build runs, which detaches it.
    const build = indexerBuild.buildDiscoveredProjectIndex;
    const detaching = vi.spyOn(indexerBuild, "buildDiscoveredProjectIndex").mockImplementationOnce(async (...args) => {
      const built = await build(...args);
      session.invalidate();
      return built;
    });
    let detached: ProjectIndex;
    try {
      detached = (await session.loadProject({ symbolGraph: "skip" })).index;
    } finally {
      detaching.mockRestore();
    }
    expect(__querySyntaxCacheStatsForTests(detached).entries).toBe(0);

    const parses = countQueryParses();
    const index = (await session.loadProject({ symbolGraph: "skip" })).index;
    expect(index).not.toBe(detached);
    const carried = await answers(index, gotos, references);
    expect(parses.filter((source) => !source.includes("unrelated"))).toEqual([]);
    expect(carried).toEqual(await coldAnswers(root, gotos, references));
  });
});
