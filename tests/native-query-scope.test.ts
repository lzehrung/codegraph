import { afterEach, describe, expect, it, vi } from "vitest";
import { supportById } from "../src/languages.js";
import { collectModuleSpecifiersFromSource } from "../src/graphs.js";
import { buildScopeIndexFromSource, collectImportsForFile, parseFile } from "../src/indexer.js";
import type { BuildReport } from "../src/indexer/types.js";
import { DEFAULT_NATIVE_SOURCE_MAX_BYTES } from "../src/native/source-limits.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import {
  getCompactImportsExecution,
  getNativeQueryExecutionForState,
  isNativeTreeSitterAvailable,
  type NativeQueryResults,
} from "../src/native/tree-sitter-native.js";

const nativeDescribe = isNativeTreeSitterAvailable() ? describe : describe.skip;

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Creates a mock binding that records which queries were non-empty.
 */
function createScopeSpy() {
  const executedKinds: string[] = [];
  const registeredKinds = new Map<number, string[]>();
  let registrations = 0;
  const binding = {
    registerQuerySet: (
      _languageId: string,
      importsQuery: string,
      exportsQuery: string,
      localsQuery: string,
      importBindingsQuery: string,
    ): number => {
      registrations += 1;
      const kinds: string[] = [];
      if (importsQuery.trim()) kinds.push("imports");
      if (exportsQuery.trim()) kinds.push("exports");
      if (localsQuery.trim()) kinds.push("locals");
      if (importBindingsQuery.trim()) kinds.push("importBindings");
      registeredKinds.set(registrations, kinds);
      return registrations;
    },
    runLanguageQueries: (_source: string, querySetId: number): NativeQueryResults => {
      executedKinds.push(...(registeredKinds.get(querySetId) ?? []));
      return {
        imports: [],
        exports: [],
        locals: [],
        importBindings: [],
      };
    },
    // Scope selection must reach native through runLanguageQueries. If it ever routes
    // through the combined call instead, this fails loudly rather than silently
    // recording no executed kinds.
    extractLanguage: (): never => {
      throw new Error("extractLanguage must not be used for scoped query execution");
    },
    supportedLanguageIds: () => ["ruby", "c", "php"],
  };
  const state = {
    loaded: true as const,
    binding,
    supportedLanguageIds: new Set(["ruby", "c", "php"]),
    origin: { mode: "workspace" as const, packageName: "@lzehrung/codegraph-native" },
  };
  return { executedKinds, registrations: () => registrations, state };
}

describe("native query scope", () => {
  it('scope "imports" only sends the imports query to native', () => {
    const support = supportById("ruby")!;
    expect(support).toBeDefined();
    const { executedKinds, state } = createScopeSpy();

    const result = getNativeQueryExecutionForState("require_relative './bar'\n", support, state, "imports");

    expect(result.results).not.toBeNull();
    expect(executedKinds).toEqual(["imports"]);
  });

  it('scope "full" sends all query kinds to native', () => {
    const support = supportById("ruby")!;
    expect(support).toBeDefined();
    const { executedKinds, state } = createScopeSpy();

    const result = getNativeQueryExecutionForState("require_relative './bar'\ndef x\nend\n", support, state, "full");

    expect(result.results).not.toBeNull();
    expect(executedKinds).toContain("imports");
    expect(executedKinds).toContain("exports");
    expect(executedKinds).toContain("locals");
    expect(executedKinds).toContain("importBindings");
  });

  it("registers each language and scope once per binding and reuses the id", () => {
    const support = supportById("ruby")!;
    const { executedKinds, registrations, state } = createScopeSpy();
    const allKinds = ["imports", "exports", "locals", "importBindings"];

    for (let call = 0; call < 3; call += 1) {
      getNativeQueryExecutionForState("def value\nend\n", support, state, "imports");
      getNativeQueryExecutionForState("def value\nend\n", support, state, "full");
    }

    expect(registrations()).toBe(2);
    expect(executedKinds).toEqual([
      ...["imports"],
      ...allKinds,
      ...["imports"],
      ...allKinds,
      ...["imports"],
      ...allKinds,
    ]);
  });

  it("defaults to full scope when no scope is specified", () => {
    const support = supportById("ruby")!;
    expect(support).toBeDefined();
    const { executedKinds, state } = createScopeSpy();

    getNativeQueryExecutionForState("def value\nend\n", support, state);

    expect(executedKinds).toContain("imports");
    expect(executedKinds).toContain("exports");
    expect(executedKinds).toContain("locals");
    expect(executedKinds).toContain("importBindings");
  });

  it('scope "imports" works for C', () => {
    const support = supportById("c")!;
    expect(support).toBeDefined();
    const { executedKinds, state } = createScopeSpy();

    getNativeQueryExecutionForState("#include <stdio.h>\n", support, state, "imports");

    expect(executedKinds).toEqual(["imports"]);
  });

  it('scope "imports" works for PHP', () => {
    const support = supportById("php")!;
    expect(support).toBeDefined();
    const { executedKinds, state } = createScopeSpy();

    getNativeQueryExecutionForState("<?php\nuse Kit\\Box;\n", support, state, "imports");

    expect(executedKinds).toEqual(["imports"]);
  });
});

nativeDescribe("native query scope with real binding", () => {
  it('scope "imports" produces correct import results from real native', () => {
    const support = supportById("ruby")!;
    const result = getNativeQueryExecutionForState(
      "require_relative './bar'\ndef helper\nend\n",
      support,
      undefined,
      "imports",
    );

    expect(result.results).not.toBeNull();
    expect(result.results!.imports.length).toBeGreaterThan(0);
    // exports, locals, importBindings should be empty since we only requested imports
    expect(result.results!.exports).toEqual([]);
    expect(result.results!.locals).toEqual([]);
    expect(result.results!.importBindings).toEqual([]);
  });

  it('scope "full" produces results for all query kinds from real native', () => {
    const support = supportById("ruby")!;
    const result = getNativeQueryExecutionForState(
      "require_relative './bar'\ndef helper\nend\n",
      support,
      undefined,
      "full",
    );

    expect(result.results).not.toBeNull();
    expect(result.results!.imports.length).toBeGreaterThan(0);
  });
});

describe("authoritative empty native results", () => {
  it("treats empty native imports as authoritative for non-normalized languages", () => {
    const support = supportById("ruby")!;
    // File with no imports -- native returns 0 matches; should not fall through to text recovery
    const emptyNativeResults: NativeQueryResults = {
      imports: [],
      exports: [],
      locals: [],
      importBindings: [],
    };
    const specs = collectModuleSpecifiersFromSource(support, "x = 1\n", {
      nativeQueries: emptyNativeResults,
    });
    expect(specs).toEqual([]);
  });

  it("treats empty native imports as authoritative for TypeScript with no import keyword", () => {
    const support = supportById("ts")!;
    const emptyNativeResults: NativeQueryResults = {
      imports: [],
      exports: [],
      locals: [],
      importBindings: [],
    };
    // Source that has no import keyword at all
    const specs = collectModuleSpecifiersFromSource(support, "export const value = 42;\n", {
      nativeQueries: emptyNativeResults,
    });
    expect(specs).toEqual([]);
  });

  it("extracts triple-slash reference specifiers", () => {
    const support = supportById("ts")!;
    const source = '/// <reference path="./globals.d.ts" />\nexport const x = 1;\n';
    const specs = collectModuleSpecifiersFromSource(support, source);
    expect(specs).toContainEqual(expect.objectContaining({ spec: "./globals.d.ts", typeOnly: true }));
  });

  it("extracts a path= attribute regardless of its position among other reference attributes", () => {
    const support = supportById("ts")!;
    const source = '/// <reference no-default-lib="true" path="./globals.d.ts" />\nexport const x = 1;\n';
    const specs = collectModuleSpecifiersFromSource(support, source);
    expect(specs).toContainEqual(expect.objectContaining({ spec: "./globals.d.ts", typeOnly: true }));
  });
});

nativeDescribe("compact imports execution", () => {
  it("returns compact results with name and text only", () => {
    const support = supportById("ruby")!;
    const execution = getCompactImportsExecution("require_relative './bar'\n", support);
    expect(execution.results).not.toBeNull();
    expect(execution.results!.imports.length).toBeGreaterThan(0);
    const firstCapture = execution.results!.imports[0]!.captures[0]!;
    // Compact captures have only name and text, no nodeType/start/end
    expect(firstCapture).toHaveProperty("name");
    expect(firstCapture).toHaveProperty("text");
    expect(firstCapture).not.toHaveProperty("nodeType");
    expect(firstCapture).not.toHaveProperty("start");
    expect(firstCapture).not.toHaveProperty("end");
  });

  it("produces the same specifiers as the full native path", () => {
    const support = supportById("ruby")!;
    const source = "require_relative './bar'\nrequire_relative './qux'\n";

    // Full native path
    const fullExecution = getNativeQueryExecutionForState(source, support, undefined, "imports");
    const fullSpecs = collectModuleSpecifiersFromSource(support, source, {
      nativeQueries: fullExecution.results,
    });

    // Compact path
    const compactExecution = getCompactImportsExecution(source, support);
    const compactSpecs = collectModuleSpecifiersFromSource(support, source, {
      compactNativeImports: compactExecution.results,
    });

    expect(compactSpecs).toEqual(fullSpecs);
  });

  it.each([
    ["a.go", 'package app\nimport "fmt"\n', "fmt"],
    ["a.js", 'const a = require("./dep");\n', "./dep"],
    ["a.py", "from pkg import name\n", "pkg"],
    ["a.ts", 'import type { A } from "./dep";\n', "./dep"],
  ])("reads %s when parseFile supplies no import captures", async (file, source, spec) => {
    const root = await createTempProjectRoot("cg-source-captures-", [{ path: file, contents: source }]);
    const parsed = await parseFile(`${root}/${file}`);
    const expected = [{ spec, ...(file.endsWith(".ts") ? { typeOnly: true } : {}) }];
    if (file.endsWith(".js")) Object.assign(expected[0]!, { exportCondition: "require" });
    expect(
      collectModuleSpecifiersFromSource(parsed.sup, parsed.source, {
        tree: parsed.tree,
        nativeQueries: parsed.nativeQueries ?? null,
      }),
    ).toEqual(expected);
  });

  it.each([
    ["ts", 'import { item } from "kit";\nconst other = require("kit");', [{ spec: "kit" }]],
    ["ts", 'import type { Item } from "kit";\nconst other = require("kit");', [{ spec: "kit", typeOnly: true }]],
    ["ts", 'const { item } = require("kit");', []],
    [
      "ts",
      'import kit = require("kit");\nimport("kit");',
      [{ spec: "kit", exportCondition: "require" }, { spec: "kit" }],
    ],
    [
      "js",
      'const kit = require("kit");\nimport("kit");',
      [{ spec: "kit", exportCondition: "require" }, { spec: "kit" }],
    ],
    [
      "js",
      'import { item } from "kit";\nconst other = require("kit");',
      [{ spec: "kit" }, { spec: "kit", exportCondition: "require" }],
    ],
  ] as const)("keeps source specifier conditions for %s: %s", (id, source, expected) => {
    expect(collectModuleSpecifiersFromSource(supportById(id)!, source)).toEqual(expected);
  });

  it.each([false, true])(
    "keeps same-named require bindings and function-body scopes (imports: %s)",
    async (supplied) => {
      const source = [
        "function first(arg) {",
        '  const { run } = require("./a");',
        "  return run(arg);",
        "}",
        "function second() {",
        '  const { run } = require("./b");',
        "  return run();",
        "}",
      ].join("\n");
      const root = await createTempProjectRoot("cg-loader-scopes-", [
        { path: "main.js", contents: source },
        { path: "a.js", contents: "exports.run = () => 1;\n" },
        { path: "b.js", contents: "exports.run = () => 2;\n" },
      ]);
      const file = `${root}/main.js`;
      const support = supportById("js")!;
      const imports = supplied ? await collectImportsForFile(file, root) : [];
      const scopes = buildScopeIndexFromSource(file, source, support, imports);
      const lines = (ranges: readonly { start: { line: number } }[]) => ranges.map(({ start }) => start.line);
      expect(
        scopes.bindings.get("run")?.map(({ import: imp, occurrences }) => [imp?.from, lines(occurrences)]),
      ).toEqual([
        [supplied ? "./a" : undefined, [2, 3]],
        [supplied ? "./b" : undefined, [6, 7]],
      ]);
      expect(scopes.allScopes.map(({ kind, map }) => [kind, [...map.keys()].sort()])).toEqual([
        ["module", ["first", "second"]],
        ["function", ["arg"]],
        ["block", ["run"]],
        ["function", []],
        ["block", ["run"]],
      ]);
    },
  );

  it("reports an oversized native source instead of a successful empty import list", () => {
    const report: BuildReport = { timings: {} };
    const onDegraded = vi.fn();
    const source = 'import "./dep";\n//' + "a".repeat(DEFAULT_NATIVE_SOURCE_MAX_BYTES);
    expect(
      collectModuleSpecifiersFromSource(supportById("js")!, source, { file: "main.js", onDegraded, report }),
    ).toEqual([]);
    expect(onDegraded).toHaveBeenCalledTimes(1);
    expect(report.backend?.native).toMatchObject({ filesFellBack: 1, fallbackReasons: { sourceTooLarge: 1 } });
  });

  it("does not treat arbitrary JavaScript string arguments as imports", () => {
    const support = supportById("js")!;
    const source = [
      'const element = requireElement("graph-container");',
      'const result = spawnSync("npm", ["run", "build"]);',
      'import realImport from "real-package";',
      'const required = require("required-package");',
    ].join("\n");

    const specs = collectModuleSpecifiersFromSource(support, source);

    expect(specs.map((entry) => entry.spec)).toEqual(["real-package", "required-package"]);
  });
});
