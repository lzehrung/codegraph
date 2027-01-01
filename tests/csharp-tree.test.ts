import {
  collectCsharpProjectUsings,
  csharpProjectConfigurationWithoutUsings,
} from "../src/util/csharp-project-usings.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import fsp from "node:fs/promises";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import {
  buildProjectIndex,
  buildProjectIndexFromFiles,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
} from "../src/index.js";
import { collectEdgesForFile } from "../src/graph-edge-collector.js";
import { collectImportsForFile } from "../src/indexer/imports.js";
import { clearCsharpResolutionCaches, resolveCsharpNamespaceTypePath } from "../src/util/resolution/csharp.js";
import { collectModuleSpecifiersFromSource } from "../src/graphs.js";
import { CSHARP_SUPPORT } from "../src/languages.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../src/languages/types.js";
import {
  __resetNativeTreeSitterBindingForTests,
  __setNativeTreeSitterBindingForTests,
  getNativeSyntaxTreeExecution,
} from "../src/native/tree-sitter-native.js";
import { loadBinding } from "../src/native/runtime.js";
import { getCsharpNamespaceRegions } from "../src/indexer/compilation-units.js";
import type { BuildReport, ImportBinding, ProjectIndex } from "../src/indexer/types.js";
import type { ParsedFileContext } from "../src/indexer/parse-context.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { columnOf, writeFixtureFiles } from "./languages/callable-consumer-fixtures.js";
import { captureCli } from "./helpers/cli.js";
import { createCodegraphMcpHandlers } from "../src/mcp/handlers.js";
import { collectCsharpImportDirectives, collectCsharpNamespaceFacts, csharpNamePath } from "../src/util/csharp-tree.js";
import { parseSyntaxTree } from "../src/util/syntax-tree.js";
import {
  CSHARP_NEARER_RECEIVER_CASES,
  csharpNearerReceiverFixture,
  CSHARP_QUALIFIED_RECEIVER_TYPES,
  csharpQualifiedReceiverFixture,
} from "./helpers/csharp-qualified-receiver-fixture.js";
import {
  CSHARP_ALIAS_CALL_SPELLINGS,
  CSHARP_GENERIC_ALIAS_CASES,
  csharpGenericAliasReceiverFixture,
  csharpAliasCallFixture,
  csharpUnknownAliasReceiverFixture,
} from "./helpers/csharp-alias-call-fixture.js";

function setNativeTreeParseFailure(message: string): () => number {
  const state = loadBinding();
  if (!state.loaded) throw new Error("Native addon required for C# tree tests");
  let attempts = 0;
  __setNativeTreeSitterBindingForTests({
    ...state,
    binding: {
      ...state.binding,
      parseSyntaxTree: () => {
        attempts += 1;
        throw new Error(message);
      },
    },
  });
  return () => attempts;
}

function setNativeTreeParseFailureFor(marker: string, message: string): void {
  const state = loadBinding();
  if (!state.loaded) throw new Error("Native addon required for C# tree tests");
  const parseSyntaxTree = state.binding.parseSyntaxTree;
  if (!parseSyntaxTree) throw new Error("Native addon does not expose parseSyntaxTree");
  __setNativeTreeSitterBindingForTests({
    ...state,
    binding: {
      ...state.binding,
      parseSyntaxTree: (source, languageId) => {
        if (source.includes(marker)) throw new Error(message);
        return parseSyntaxTree(source, languageId);
      },
    },
  });
}

/**
 * Fails parsing and extraction for sources containing `marker`, so that file indexes without a tree.
 * Returns how many native reads of such a source have failed so far.
 */
function setNativeIndexingFailureFor(marker: string, message: string): () => number {
  const state = loadBinding();
  if (!state.loaded) throw new Error("Native addon required for C# tree tests");
  const { parseSyntaxTree, extractLanguage } = state.binding;
  if (!parseSyntaxTree) throw new Error("Native addon does not expose parseSyntaxTree");
  let failures = 0;
  __setNativeTreeSitterBindingForTests({
    ...state,
    binding: {
      ...state.binding,
      parseSyntaxTree: (source, languageId) => {
        if (source.includes(marker)) {
          failures += 1;
          throw new Error(message);
        }
        return parseSyntaxTree(source, languageId);
      },
      extractLanguage: (source, querySetId) => {
        if (source.includes(marker)) {
          failures += 1;
          throw new Error(message);
        }
        return extractLanguage(source, querySetId);
      },
    },
  });
  return () => failures;
}

function countNativeTreeParses(): () => number {
  const state = loadBinding();
  if (!state.loaded) throw new Error("Native addon required for C# tree tests");
  const { parseSyntaxTree, extractLanguage, runLanguageQueries, runImportsQueryCompact } = state.binding;
  if (!parseSyntaxTree) throw new Error("Native addon does not expose parseSyntaxTree");
  let count = 0;
  // Every native entry point that reads source parses it, including the query-only passes.
  __setNativeTreeSitterBindingForTests({
    ...state,
    binding: {
      ...state.binding,
      parseSyntaxTree: (source, languageId) => {
        count += 1;
        return parseSyntaxTree(source, languageId);
      },
      extractLanguage: (source, querySetId) => {
        count += 1;
        return extractLanguage(source, querySetId);
      },
      runLanguageQueries: (source, querySetId) => {
        count += 1;
        return runLanguageQueries(source, querySetId);
      },
      ...(runImportsQueryCompact
        ? {
            runImportsQueryCompact: (source: string, querySetId: number) => {
              count += 1;
              return runImportsQueryCompact(source, querySetId);
            },
          }
        : {}),
    },
  });
  return () => count;
}
function countNativeReadsContaining(marker: string): () => number {
  const state = loadBinding();
  if (!state.loaded) throw new Error("Native addon required for C# tree tests");
  const { parseSyntaxTree, extractLanguage } = state.binding;
  if (!parseSyntaxTree || !extractLanguage) throw new Error("Native addon does not expose parse and extract");
  let count = 0;
  __setNativeTreeSitterBindingForTests({
    ...state,
    binding: {
      ...state.binding,
      parseSyntaxTree: (source, languageId) => {
        if (source.includes(marker)) count += 1;
        return parseSyntaxTree(source, languageId);
      },
      extractLanguage: (source, querySetId) => {
        if (source.includes(marker)) count += 1;
        return extractLanguage(source, querySetId);
      },
    },
  });
  return () => count;
}

function treeForSource(source: string): SyntaxTreeLike {
  const tree = parseSyntaxTree(source, CSHARP_SUPPORT).tree;
  if (!tree) throw new Error("Expected a C# syntax tree");
  return tree;
}

afterEach(() => {
  __resetNativeTreeSitterBindingForTests();
});

describe("C# syntax-tree outcomes", () => {
});

describe("C# namespace declarations in conditional directives", () => {
});
describe("C# namespace type-index completeness", () => {
});
describe("C# partial type selection", () => {
});
describe("C# import tree reuse", () => {
  it("does not reparse a caller-supplied tree", async () => {
    const root = process.cwd();
    const file = path.join(root, "src", "CsharpTreeReuse.cs");
    const source = "class Main {}\n";
    const tree = treeForSource(source);
    const parseCount = countNativeTreeParses();
    const optionsWithTree = { source, sup: CSHARP_SUPPORT, nativeQueries: null, tree };

    await collectImportsForFile(file, root, optionsWithTree);
    expect(parseCount()).toBe(0);

    await collectImportsForFile(file, root, { source, sup: CSHARP_SUPPORT, nativeQueries: null });
    expect(parseCount()).toBe(1);
  });

  it("parses a C# file once when edges are collected without a parsed context", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-edge-tree-once-"));
    const plain = path.join(root, "Plain.cs");
    const second = path.join(root, "Second.cs");
    const importer = path.join(root, "Importer.cs");
    try {
      await writeFile(plain, "class Plain {}\n", "utf8");
      await writeFile(second, "class Second {}\n", "utf8");
      await writeFile(importer, "using System.Text;\nclass Importer {}\n", "utf8");
      const parseCount = countNativeTreeParses();

      // Neither file has a directive to resolve, so the only native read is the one that finds none.
      expect(await collectEdgesForFile(plain, root, undefined, {})).toEqual([]);
      expect(parseCount()).toBe(1);
      expect(await collectEdgesForFile(second, root, undefined, {})).toEqual([]);
      expect(parseCount()).toBe(2);

      // The single tree still yields the file's directives.
      const edges = await collectEdgesForFile(importer, root, undefined, {});
      expect(edges.map((edge) => edge.raw)).toEqual(["System.Text"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("accounts a C# file's native parse when edges are collected without a parsed context", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-edge-native-report-"));
    const importer = path.join(root, "Importer.cs");
    const source = "using System.Text;\nclass Importer {}\n";
    try {
      await writeFile(importer, source, "utf8");

      const report: BuildReport = { timings: {} };
      await collectEdgesForFile(importer, root, undefined, { report });
      expect(report.backend?.native).toMatchObject({
        enabled: true,
        filesUsed: 1,
        filesFellBack: 0,
        byLanguage: { csharp: { filesSeen: 1, filesUsed: 1, filesFellBack: 0 } },
      });

      // A supplied context was accounted when it was built, so collecting its edges counts nothing more.
      const supplied: BuildReport = { timings: {} };
      await collectEdgesForFile(importer, root, undefined, {
        parsed: { source, sup: CSHARP_SUPPORT },
        report: supplied,
      });
      expect(supplied.backend?.native.filesUsed ?? 0).toBe(0);
      expect(supplied.backend?.native.byLanguage.csharp?.filesSeen ?? 0).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("counts a C# file whose tree is unavailable as one native fallback and one parser degradation", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-edge-native-fallback-"));
    const importer = path.join(root, "Importer.cs");
    try {
      await writeFile(importer, "using System.Text;\nclass Importer {}\n", "utf8");
      const parseAttempts = setNativeTreeParseFailure("forced C# edge tree failure");

      const report: BuildReport = { timings: {} };
      expect(await collectEdgesForFile(importer, root, undefined, { report })).toEqual([]);
      expect(report.backend?.native).toMatchObject({
        enabled: false,
        filesUsed: 0,
        filesFellBack: 1,
        fallbackReasons: { queryFailure: 1 },
        byLanguage: { csharp: { filesSeen: 1, filesUsed: 0, filesFellBack: 1 } },
        errors: [
          {
            file: importer.replace(/\\/g, "/"),
            languageId: "csharp",
            reason: "queryFailure",
            message: "forced C# edge tree failure",
          },
        ],
      });
      expect(report.backend?.parser).toMatchObject({
        total: 1,
        byLanguage: { csharp: 1 },
        files: [
          {
            file: importer.replace(/\\/g, "/"),
            languageId: "csharp",
            nativeFallbackReason: "queryFailure",
            nativeError: "forced C# edge tree failure",
          },
        ],
      });
      // The failed tree is the file's one parse attempt: reading its directives must not parse it again.
      expect(parseAttempts()).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C# namespace resolution cache mappings", () => {
});
describe("C# alias namespace parse reporting", () => {
  it("reports failed namespace candidates while handling a namespace alias", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-parse-report-"));
    const main = path.join(root, "Main.cs");
    const namespaceFile = path.join(root, "Namespace.cs");
    const unparsedFile = path.join(root, "Unparsed.cs");
    const source = "using A = N;\nclass Main {}\n";
    const report: BuildReport = { timings: {} };
    try {
      await writeFile(main, source, "utf8");
      await writeFile(namespaceFile, "namespace N; public class Box {}\n", "utf8");
      await writeFile(unparsedFile, "// CSHARP_PARSE_FAILURE\nnamespace Other; class Hidden {}\n", "utf8");
      setNativeTreeParseFailureFor("CSHARP_PARSE_FAILURE", "forced C# alias namespace parse failure");

      const bindings = await collectImportsForFile(main, root, { source, sup: CSHARP_SUPPORT, report });
      expect(bindings).toContainEqual(expect.objectContaining({ kind: "namespace", localNS: "A", from: "N" }));
      expect(report.backend?.parser).toMatchObject({
        total: 1,
        byLanguage: { csharp: 1 },
        files: [
          {
            file: unparsedFile.replace(/\\/g, "/"),
            languageId: "csharp",
            nativeFallbackReason: "queryFailure",
            nativeError: "forced C# alias namespace parse failure",
          },
        ],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("keeps a type alias unresolved when a candidate parse fails despite one namespace target", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-type-alias-partial-"));
    const main = path.join(root, "Main.cs");
    const namespaceFile = path.join(root, "Namespace.cs");
    const failedCandidate = path.join(root, "Box.cs");
    const source = "using A = N.Box;\nclass Main {}\n";
    const report: BuildReport = { timings: {} };
    try {
      await writeFile(main, source, "utf8");
      await writeFile(namespaceFile, "namespace N; public class Other {}\n", "utf8");
      await writeFile(failedCandidate, "// CSHARP_PARSE_FAILURE\nnamespace N; public class Box {}\n", "utf8");
      setNativeTreeParseFailureFor("CSHARP_PARSE_FAILURE", "forced C# type candidate parse failure");

      const bindings = await collectImportsForFile(main, root, { source, sup: CSHARP_SUPPORT, report });
      const alias = bindings.find((binding) => binding.kind === "named" && binding.local === "A");

      expect(alias).toMatchObject({
        kind: "named",
        local: "A",
        imported: "Box",
        from: "N.Box",
        resolved: { external: "N.Box" },
      });
      expect(typeof alias?.resolved).not.toBe("string");
      expect(report.backend?.parser?.files).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            file: failedCandidate.replace(/\\/g, "/"),
            languageId: "csharp",
            nativeFallbackReason: "queryFailure",
            nativeError: "forced C# type candidate parse failure",
          }),
        ]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
/** Main.cs for the alias-scan projects: `A` aliases namespace `N`, and each use names `N.Box` through it. */
const aliasScanMainLines = [
  "using A = N;",
  "class Holder { public int Count; }",
  "class Use {",
  "  A::Box aliased;",
  "  A.Box dotted;",
  "  object Make() { return new A::Box(); }",
  "  void Run() { A::Box.Go(); }",
  "  void Dotted() { A.Box.Go(); }",
  "  int Value(Holder A) => A.Count;",
  "  void Qualified(Holder A) { A::Box.Go(); }",
  "}",
];

/**
 * Writes the alias-scan project. `N.Box` is declared once, and Unparsed.cs, whose declarations are unknown while
 * native indexing fails for its marker, could declare another one.
 */
async function writeAliasScanProject(root: string): Promise<void> {
  await writeFixtureFiles(root, {
    "Box.cs": "namespace N; public class Box { public static void Go() {} }\n",
    "Unparsed.cs": "// CSHARP_ALIAS_SCAN_FAILURE\nnamespace Elsewhere; public class Hidden {}\n",
    "Main.cs": aliasScanMainLines.join("\n") + "\n",
  });
}

/** What each consumer reports for the alias uses in the alias-scan project's Main.cs. */
async function aliasScanConsumers(index: ProjectIndex, root: string) {
  const main = path.join(root, "Main.cs");
  const goto: string[] = [];
  for (const [line, token] of [
    [4, "Box"],
    [5, "Box"],
    [6, "Box"],
    [7, "Box"],
    [7, "Go"],
    [8, "Box"],
    [8, "Go"],
    [9, "Count"],
    [10, "Go"],
  ] as const) {
    const result = await goToDefinition(index, { file: main, line, column: columnOf(aliasScanMainLines, line, token) });
    goto.push(result.status === "ok" ? path.basename(result.definition.file) : result.status);
  }
  const references = await findReferences(index, { file: path.join(root, "Box.cs"), line: 1, column: 27 });
  const graph = await buildSymbolGraphDetailed(index);
  return {
    goto,
    references:
      references.status === "ok"
        ? references.references
            .filter((reference) => fileIdentityKey(reference.file) === fileIdentityKey(main))
            .map((reference) => reference.range.start.line)
        : references.status,
    graphEdges: graph.edges
      .flatMap((edge) => {
        const from = graph.nodes.get(edge.from);
        const to = graph.nodes.get(edge.to);
        const leavesMain = from && to && fileIdentityKey(from.file) === fileIdentityKey(main);
        return leavesMain && fileIdentityKey(to.file) !== fileIdentityKey(main) && from.kind !== "namespaceImport"
          ? [`${from.name} ${edge.label} ${path.basename(to.file)}`]
          : [];
      })
      .sort(),
    dependencies: index.graph.edges
      .filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(main) && edge.to.type === "file")
      .map((edge) => (edge.to.type === "file" ? path.basename(edge.to.path) : ""))
      .sort(),
  };
}

/** While Unparsed.cs's declarations are unknown, the dependency edge stays and no consumer names a type through `A`. */
const aliasScanUnproven = {
  // A parameter named `A` still makes `A.Count` a member of that value; `A::` reaches aliases only.
  goto: [...Array.from({ length: 7 }, () => "not_found"), "Main.cs", "not_found"],
  references: [],
  graphEdges: [],
  dependencies: ["Box.cs"],
};

/** Once every file's declarations are known, the one declaring file is proven and every consumer follows the alias. */
const aliasScanProven = {
  goto: [...Array.from({ length: 7 }, () => "Box.cs"), "Main.cs", "Box.cs"],
  references: [4, 5, 6, 7, 8, 10],
  graphEdges: [
    "Dotted calls Box.cs",
    "Dotted uses Box.cs",
    "Dotted uses Box.cs",
    "Make instantiates Box.cs",
    "Make uses Box.cs",
    "Qualified calls Box.cs",
    "Run calls Box.cs",
    "Run uses Box.cs",
    "Run uses Box.cs",
  ],
  dependencies: ["Box.cs"],
};

describe("C# namespace resolution failures and parser reporting", () => {

  it("records C# candidate parse failures while collecting dependency edges", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-edge-parse-report-"));
    const main = path.join(root, "Main.cs");
    const typeFile = path.join(root, "Box.cs");
    const failedCandidate = path.join(root, "Unparsed.cs");
    const source = "using B = N.Box;\nclass Main { B value; }\n";
    const report: BuildReport = { timings: {} };
    try {
      await writeFile(main, source, "utf8");
      await writeFile(typeFile, "namespace N; public class Box {}\n", "utf8");
      await writeFile(failedCandidate, "// CSHARP_EDGE_PARSE_FAILURE\nnamespace Other; class Hidden {}\n", "utf8");
      setNativeTreeParseFailureFor("CSHARP_EDGE_PARSE_FAILURE", "forced C# edge candidate parse failure");

      const edges = await collectEdgesForFile(main, root, undefined, {
        parsed: { source, sup: CSHARP_SUPPORT },
        report,
      });

      expect(edges).toEqual(
        expect.arrayContaining([expect.objectContaining({ to: { type: "external", name: "N.Box" } })]),
      );
      expect(report.backend?.parser).toMatchObject({
        total: 1,
        byLanguage: { csharp: 1 },
        files: [
          expect.objectContaining({
            file: failedCandidate.replace(/\\/g, "/"),
            languageId: "csharp",
            nativeFallbackReason: "queryFailure",
            nativeError: "forced C# edge candidate parse failure",
          }),
        ],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("counts repeated C# alias candidate failures once per file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-parse-report-dedup-"));
    const main = path.join(root, "Main.cs");
    const typeFile = path.join(root, "Box.cs");
    const failedCandidate = path.join(root, "Unparsed.cs");
    const source = "using A = N.Box;\nusing B = N.Box;\nclass Main {}\n";
    const report: BuildReport = { timings: {} };
    try {
      await writeFile(main, source, "utf8");
      await writeFile(typeFile, "namespace N; public class Box {}\n", "utf8");
      await writeFile(failedCandidate, "// CSHARP_ALIAS_DEDUP_FAILURE\nnamespace Other; class Hidden {}\n", "utf8");
      setNativeTreeParseFailureFor("CSHARP_ALIAS_DEDUP_FAILURE", "forced C# alias dedup parse failure");

      const bindings = await collectImportsForFile(main, root, { source, sup: CSHARP_SUPPORT, report });

      expect(bindings.filter((binding) => binding.kind === "named" && ["A", "B"].includes(binding.local))).toHaveLength(
        2,
      );
      expect(report.backend?.parser).toMatchObject({
        total: 1,
        byLanguage: { csharp: 1 },
        files: [expect.objectContaining({ file: failedCandidate.replace(/\\/g, "/"), languageId: "csharp" })],
      });
      expect(report.backend?.parser?.files).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
describe("C# using directive inside a namespace while a project file has no syntax tree", () => {
  const unparsed = "// CSHARP_DIRECTIVE_SCAN_FAILURE\nnamespace Elsewhere; public class Hidden {}\n";
  const global = "namespace N;\npublic class Thing {}\n";
  const scoped = "namespace A.N;\npublic class Thing {}\n";

  /** Where `token` on the line of Use.cs that declares `class Use` goes, and which Use.cs lines reference `N.Thing`. */
  async function bindingOutcome(root: string, lines: string[], token: string) {
    const index = await buildProjectIndex(root, { cache: "off", useNativeWorkers: false });
    const useFile = path.join(root, "Use.cs");
    const line = lines.findIndex((text) => text.includes("class Use")) + 1;
    const result = await goToDefinition(index, { file: useFile, line, column: columnOf(lines, line, token) });
    const references = await findReferences(index, {
      file: path.join(root, "Global.cs"),
      line: 2,
      column: global.split("\n")[1]!.indexOf("Thing") + 1,
    });
    return {
      goto: result.status === "ok" ? path.basename(result.definition.file) : result.status,
      references:
        references.status === "ok"
          ? references.references
              .filter((reference) => fileIdentityKey(reference.file) === fileIdentityKey(useFile))
              .map((reference) => reference.range.start.line)
          : references.status,
    };
  }

  const forms = [
    { name: "a using", lines: ["namespace A {", "  using N;", "  class Use { Thing value; }", "}"], token: "Thing" },
    { name: "an alias", lines: ["namespace A {", "  using T = N.Thing;", "  class Use { T value; }", "}"], token: "T" },
  ];
  const unprovenStates = [
    // Unparsed.cs could declare `A.N`, which would come before the global `N`.
    { name: "an unread file", files: { "Unparsed.cs": unparsed } },
    // A declaration that was read is still known beside the unread file.
    { name: "an unread file and A.N", files: { "Unparsed.cs": unparsed, "Scoped.cs": scoped } },
    { name: "A.N", files: { "Scoped.cs": scoped } },
  ];

  describe.each(forms)("$name inside a namespace", ({ lines, token }) => {
    const useLine = lines.findIndex((text) => text.includes("class Use")) + 1;

    it("binds the global N when every file is read and none declares A.N", async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-directive-complete-"));
      try {
        await writeFixtureFiles(root, { "Global.cs": global, "Use.cs": lines.join("\n") + "\n" });

        const bound = await bindingOutcome(root, lines, token);
        expect(bound.goto).toBe("Global.cs");
        expect(bound.references).toContain(useLine);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  it("keeps a directive outside every namespace on the global declaration beside an unread file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-directive-incomplete-global-"));
    try {
      setNativeIndexingFailureFor("CSHARP_DIRECTIVE_SCAN_FAILURE", "forced C# directive scan failure");
      const lines = ["using N;", "namespace A {", "  class Use { Thing value; }", "}"];
      await writeFixtureFiles(root, {
        "Global.cs": global,
        "Scoped.cs": scoped,
        "Unparsed.cs": unparsed,
        "Use.cs": lines.join("\n") + "\n",
      });

      // A directive before every namespace resolves its target from the global namespace, whatever `A` declares.
      expect((await bindingOutcome(root, lines, "Thing")).goto).toBe("Global.cs");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  describe("a shadowed using beside another using", () => {
    const lines = ["using Other;", "namespace A {", "  using N;", "  class Use { Thing value; }", "}"];
    const files = {
      "Global.cs": "namespace N;\npublic class Different {}\n",
      "Other.cs": "namespace Other;\npublic class Thing {}\n",
      "Use.cs": lines.join("\n") + "\n",
    };

    async function thingTarget(root: string): Promise<string> {
      const index = await buildProjectIndex(root, { cache: "off", useNativeWorkers: false });
      const result = await goToDefinition(index, {
        file: path.join(root, "Use.cs"),
        line: 4,
        column: columnOf(lines, 4, "Thing"),
      });
      return result.status === "ok" ? path.basename(result.definition.file) : result.status;
    }

    it("binds the other using when every file is read and none declares A.N", async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-directive-complete-star-"));
      try {
        await writeFixtureFiles(root, files);

        expect(await thingTarget(root)).toBe("Other.cs");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("a dotted name led by a name that a shadowed using may bring in", () => {
    const lines = ["namespace A {", "  using N;", "  class Use { B.Thing value; void Make() { B.Thing.Run(); } }", "}"];
    const files = {
      "Global.cs": "namespace N;\npublic class Other {}\n",
      "Decoy.cs": "namespace B;\npublic class Thing { public static void Run() {} }\n",
      "Use.cs": lines.join("\n") + "\n",
    };

    async function thingTargets(root: string): Promise<string[]> {
      const index = await buildProjectIndex(root, { cache: "off", useNativeWorkers: false });
      const targets: string[] = [];
      for (const token of ["Thing value", "Run"]) {
        const result = await goToDefinition(index, {
          file: path.join(root, "Use.cs"),
          line: 3,
          column: columnOf(lines, 3, token),
        });
        targets.push(result.status === "ok" ? path.basename(result.definition.file) : result.status);
      }
      return targets;
    }

    it("reaches the namespace B when every file is read and none declares A.N", async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-directive-complete-dotted-"));
      try {
        await writeFixtureFiles(root, files);

        expect(await thingTargets(root)).toEqual(["Decoy.cs", "Decoy.cs"]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});
describe("C# using-directive discovery", () => {
});
describe("C# alias shadowing facts", () => {
  it("decides alias shadowing from the current index's declarations", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-facts-"));
    const real = path.join(root, "Real.cs");
    const main = path.join(root, "Main.cs");
    const mainLines = [
      "using X = Real;",
      "namespace Local {",
      "  class Use { X.Target a; X.Target b; X.Target c; }",
      "}",
    ];
    const options = { useNativeWorkers: false, keepParsed: true };
    const targets = async (index: ProjectIndex): Promise<string[]> => {
      const found: string[] = [];
      for (const match of mainLines[2]!.matchAll(/Target/gu)) {
        const result = await goToDefinition(index, { file: main, line: 3, column: match.index + 1 });
        found.push(result.status === "ok" ? path.basename(result.definition.file) : result.status);
      }
      return found;
    };
    try {
      await writeFile(real, "namespace Real; public class Target {}\n", "utf8");
      await writeFile(main, mainLines.join("\n") + "\n", "utf8");
      const index = await buildProjectIndexFromFiles(root, [real, main], options);
      expect(await targets(index)).toEqual(["Real.cs", "Real.cs", "Real.cs"]);

      // An index that also declares `Local.X` shadows the alias; the first index still binds it.
      const shadow = path.join(root, "Shadow.cs");
      await writeFile(shadow, "namespace Local.X; public class Other {}\n", "utf8");
      const shadowed = await buildProjectIndexFromFiles(root, [real, main, shadow], options);
      expect(await targets(shadowed)).toEqual(["not_found", "not_found", "not_found"]);
      expect(await targets(index)).toEqual(["Real.cs", "Real.cs", "Real.cs"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C# project with a file whose syntax tree is unavailable", () => {
  const callerLines = ["public class B { public int Run() { return A.M(); } }"];
  const targetLines = ["public class A { public static int M() { return 1; } }"];
  /** Over the native node cap, so Big.cs indexes without a tree. */
  const unprojectable = [
    "namespace Gen {",
    "  public class Big {",
    "    public A Field;",
    ...Array.from({ length: 70000 }, (_, field) => `    public int F${field};`),
    "  }",
    "}",
    "",
  ].join("\n");

  async function writeProject(root: string): Promise<void> {
    await writeFixtureFiles(root, {
      "A.cs": targetLines.join("\n") + "\n",
      "B.cs": callerLines.join("\n") + "\n",
      "Big.cs": unprojectable,
    });
  }

  it("answers every disk-cached CLI goto the same", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-unprojectable-cli-"));
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-unprojectable-cli-cache-"));
    try {
      await writeProject(root);
      const position = `${path.join(root, "B.cs")}:1:${columnOf(callerLines, 1, "M()")}`;
      const runs: string[] = [];
      // The first run builds and persists the index; the next two load it from disk.
      for (let run = 0; run < 3; run += 1) {
        const result = await captureCli(["goto", position, "--root", root, "--cache-dir", cacheDir, "--json"]);
        const outcome = result.stdout
          ? (JSON.parse(result.stdout) as { status: string; definition?: { file: string } })
          : null;
        runs.push(outcome?.definition ? path.basename(outcome.definition.file) : (outcome?.status ?? result.stderr));
      }
      expect(runs).toEqual(["A.cs", "A.cs", "A.cs"]);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(cacheDir, { recursive: true, force: true });
    }
  });
});

describe("C# namespace scan with a file that cannot be parsed", () => {
  it("reads the failing file as often however many using directives resolve", async () => {
    const failuresFor = async (importers: number): Promise<number> => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-scan-once-"));
      try {
        const files: Record<string, string> = {
          "Target.cs": "namespace N; public class T {}\n",
          "Unparsed.cs": "// CSHARP_SCAN_ONCE_FAILURE\nnamespace Elsewhere; public class Hidden {}\n",
        };
        for (let importer = 0; importer < importers; importer += 1) {
          files[`Use${importer}.cs`] = `using N;\nusing Alias = N.T;\nclass Use${importer} {}\n`;
        }
        await writeFixtureFiles(root, files);
        const failures = setNativeIndexingFailureFor("CSHARP_SCAN_ONCE_FAILURE", "forced C# scan failure");
        await buildProjectIndex(root, { cache: "off", useNativeWorkers: false });
        return failures();
      } finally {
        __resetNativeTreeSitterBindingForTests();
        await rm(root, { recursive: true, force: true });
      }
    };

    // Unparsed.cs fails each time it is read, and the project scan that reads it is shared by the whole build.
    expect(await failuresFor(10)).toBe(await failuresFor(2));
  });
});

describe("C# qualified receiver syntax", () => {

  it.each(CSHARP_NEARER_RECEIVER_CASES)("parses $root under a $scope root without recovery", ({ root, scope }) => {
    const fixture = csharpNearerReceiverFixture(root, scope);
    for (const source of Object.values(fixture.files)) {
      const { tree } = getNativeSyntaxTreeExecution(source, CSHARP_SUPPORT);
      expect(tree).not.toBeNull();
      if (!tree) throw new Error("Expected native C# qualified receiver syntax");
      expect([...tree.kindIds].filter((id) => tree.kinds[id] === "ERROR")).toEqual([]);
      expect([...tree.isMissing].filter(Boolean)).toEqual([]);
    }
  });
});

describe("C# lowercase alias call syntax", () => {
  it.each(CSHARP_ALIAS_CALL_SPELLINGS)("parses %s aliases and shadowing values without recovery", (alias) => {
    for (const fixture of [csharpAliasCallFixture(alias), csharpUnknownAliasReceiverFixture(alias)]) {
      for (const source of Object.values(fixture.files)) {
        const { tree } = getNativeSyntaxTreeExecution(source, CSHARP_SUPPORT);
        expect(tree).not.toBeNull();
        if (!tree) throw new Error("Expected native C# alias syntax");
        expect([...tree.kindIds].filter((id) => tree.kinds[id] === "ERROR")).toEqual([]);
        expect([...tree.isMissing].filter(Boolean)).toEqual([]);
      }
    }
  });

  it.each(CSHARP_GENERIC_ALIAS_CASES)(
    "parses alias $alias beside $scope parameter $parameter without recovery",
    ({ alias, parameter, scope }) => {
      const fixture = csharpGenericAliasReceiverFixture(alias, parameter, scope);
      for (const source of Object.values(fixture.files)) {
        const { tree } = getNativeSyntaxTreeExecution(source, CSHARP_SUPPORT);
        expect(tree).not.toBeNull();
        if (!tree) throw new Error("Expected native C# generic alias syntax");
        expect([...tree.kindIds].filter((id) => tree.kinds[id] === "ERROR")).toEqual([]);
        expect([...tree.isMissing].filter(Boolean)).toEqual([]);
      }
    },
  );
});

it("reads literal project Using items from syntax nodes without comments, conditions, or MSBuild expansion", () => {
  const source = `<Project>
    <!-- <Using Include="Comment.Decoy" /> -->
    <PropertyGroup><Using Include="Property.Decoy" /></PropertyGroup>
    <ItemGroup>
      <Using Include="Lib.Rendering" />
      <Using Include="Lib.Tools" Static="true" />
      <Using Include="Lib.Target" Alias="A" />
      <Using Include="Conditional.Decoy" Condition="false" />
      <Using Include="$(Dynamic).Decoy" />
    </ItemGroup>
    <ItemGroup Condition="false"><Using Include="Group.Decoy" /></ItemGroup>
    <Choose><When Condition="false"><ItemGroup><Using Include="Choose.Decoy" /></ItemGroup></When></Choose>
  </Project>`;
  expect(collectCsharpProjectUsings(source)).toEqual([
    { from: "Lib.Rendering", isStatic: false },
    { from: "Lib.Tools", isStatic: true },
    { from: "Lib.Target", alias: "A", isStatic: false },
  ]);
});

it("decodes XML entities and splits Include and Remove item identities", () => {
  const source = `<Project><ItemGroup>
    <Using Include="NsA; Ns&#x42;;Ns&#67;" />
    <Using Include="System.ReadOnlySpan&lt;char&gt;" Alias="Span" />
    <Using Include="A&amp;B&quot;C&apos;D" />
    <Using Remove="NsA;NsB" />
  </ItemGroup></Project>`;
  expect(collectCsharpProjectUsings(source)).toEqual([
    { from: "NsA", isStatic: false },
    { from: "NsB", isStatic: false },
    { from: "NsC", isStatic: false },
    { from: "System.ReadOnlySpan<char>", alias: "Span", isStatic: false },
    { from: "A&B\"C'D", isStatic: false },
    { from: "NsA", isStatic: false, remove: true },
    { from: "NsB", isStatic: false, remove: true },
  ]);
});

it("excludes query-time Using items from project configuration without ignoring other settings", () => {
  const project =
    '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Package" Version="1.0"/></ItemGroup></Project>';
  const usings = project.replace("</Project>", '<ItemGroup><Using Include="One"/></ItemGroup></Project>');
  const edited = usings.replace('Include="One"', 'Include="Two" Alias="T"');
  expect(csharpProjectConfigurationWithoutUsings(usings)).toBe(csharpProjectConfigurationWithoutUsings(project));
  expect(csharpProjectConfigurationWithoutUsings(edited)).toBe(csharpProjectConfigurationWithoutUsings(project));
  expect(csharpProjectConfigurationWithoutUsings(project.replace('Version="1.0"', 'Version="2.0"'))).not.toBe(
    csharpProjectConfigurationWithoutUsings(project),
  );
  expect(
    csharpProjectConfigurationWithoutUsings('<Project><ItemGroup><Using Include="One"/></ItemGroup></Project>'),
  ).toBeUndefined();
  expect(csharpProjectConfigurationWithoutUsings("<Project/>")).toBeUndefined();
});

it.each(['<?xml version="1.0"?>', '\uFEFF<?xml version="1.0" encoding="utf-8"?>', "\uFEFF"])(
  "normalizes Using-only XML declarations and BOMs (%s)",
  (preamble) => {
    const project = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><Version>1</Version></PropertyGroup></Project>';
    const withUsing = project.replace("</Project>", '<ItemGroup><Using Include="One"/></ItemGroup></Project>');
    const expected = csharpProjectConfigurationWithoutUsings(project);
    expect(expected).toBeDefined();
    expect(csharpProjectConfigurationWithoutUsings(preamble + withUsing)).toBe(expected);
    expect(csharpProjectConfigurationWithoutUsings(preamble + withUsing)).not.toBe(preamble + withUsing);
    expect(
      csharpProjectConfigurationWithoutUsings(
        preamble + '<Project><ItemGroup><Using Include="One"/></ItemGroup></Project>',
      ),
    ).toBeUndefined();
    expect(collectCsharpProjectUsings(preamble + withUsing)).toEqual([{ from: "One", isStatic: false }]);
  },
);

it("reads literal child Alias and Static metadata without inventing namespace imports", () => {
  expect(
    collectCsharpProjectUsings(`<Project><ItemGroup>
      <Using Include="Lib.Widget"><Alias>A</Alias></Using>
      <Using Include="Lib.Tools"><Static>true</Static></Using>
      <Using Include="Lib.Widget" Alias="Old"><Alias>New</Alias></Using>
      <Using Include="Conditional"><Alias Condition="false">A</Alias></Using>
      <Using Include="Expanded"><Static>$(Flag)</Static></Using>
      <Using Include="Unknown"><Other>metadata</Other></Using>
    </ItemGroup></Project>`),
  ).toEqual([
    { from: "Lib.Widget", alias: "A", isStatic: false },
    { from: "Lib.Tools", isStatic: true },
    { from: "Lib.Widget", alias: "New", isStatic: false },
  ]);
});

it("keeps ordinary XML shapes, invalid entities, and unsupported build forms distinct", () => {
  expect(
    collectCsharpProjectUsings(`<Project><ItemGroup Label="Imports">
      <Using Include='A.B' Alias='X'></Using>
      <Using Include="
        C.D
      " Static="True"/>
      <Using Include="Bad&#0;Name;Bad&#xD800;Name"/>
      <Using Include="Lib.Widget" Alias="Bad&#0;Alias"/>
      <Using Include="Lib.Widget"><Alias>Bad&#xD800;Alias</Alias></Using>
      <Using Include="Conditional" Condition="false"/>
      <Using Include="@(Names)"/>
    </ItemGroup>
    <Target Name="Build"><ItemGroup><Using Include="Target.Decoy"/></ItemGroup></Target>
    <Choose><When Condition="true"><ItemGroup><Using Include="Choose.Decoy"/></ItemGroup></When></Choose>
    </Project>`),
  ).toEqual([
    { from: "A.B", alias: "X", isStatic: false },
    { from: "C.D", isStatic: true },
  ]);
});

it("keeps incomplete project XML as configuration instead of hiding its error", () => {
  const malformed = '<Project><ItemGroup><Using Include="One"/><Broken';
  expect(csharpProjectConfigurationWithoutUsings(malformed)).toBe(malformed);
});
