import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import fsp from "node:fs/promises";
import { useTypeScriptEngine } from "./helpers/engine.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { buildProjectIndex } from "../src/indexer.js";
import { fileIdentityKey } from "../src/util/paths.js";
import type { BuildReport } from "../src/indexer/types.js";

const normalizePath = (value: string): string => value.replace(/\\/g, "/");

type TokenRange = {
  start: { line: number; column: number; index: number };
  end: { line: number; column: number; index: number };
};

function positionForIndex(source: string, index: number): TokenRange["start"] {
  const prefix = source.slice(0, index);
  const lineStart = prefix.lastIndexOf("\n") + 1;
  return { line: prefix.split("\n").length, column: index - lineStart + 1, index };
}

/** Exact UTF-16 range of the first occurrence of `token` in `source`. */
function rangeForToken(source: string, token: string): TokenRange {
  const index = source.indexOf(token);
  if (index < 0) throw new Error(`token not found: ${token}`);
  return { start: positionForIndex(source, index), end: positionForIndex(source, index + token.length) };
}

describe("detailed symbol graph in native-only installs", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    vi.doUnmock("../src/native/tree-sitter-native.js");
  });

  it("skips files cleanly when syntax-tree fallback is unavailable", async () => {
    const root = await mkTmpDir("cg-detailed-native-only-");
    await fsp.writeFile(path.join(root, "legacy.js"), "export function render(value) { return value; }\n", "utf8");
    await fsp.writeFile(
      path.join(root, "template.html"),
      "<div><script>export const value = 1;</script></div>\n",
      "utf8",
    );

    const index = await buildProjectIndex(root);
    index.parsed = new Map();

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let syntaxTreeAvailable = false;

    vi.resetModules();
    vi.doMock("../src/native/tree-sitter-native.js", async () => {
      const actual = await vi.importActual<typeof import("../src/native/tree-sitter-native.js")>(
        "../src/native/tree-sitter-native.js",
      );
      return {
        ...actual,
        getNativeSyntaxTreeExecution: vi.fn((...args: Parameters<typeof actual.getNativeSyntaxTreeExecution>) => {
          if (syntaxTreeAvailable) return actual.getNativeSyntaxTreeExecution(...args);
          return { tree: null, fallbackReason: "unavailable" };
        }),
      };
    });

    const { buildSymbolGraphDetailed } = await import("../src/graphs.js");
    const detailed = await buildSymbolGraphDetailed(index);
    const warnings = warnSpy.mock.calls.map((call) => String(call[0] ?? ""));

    expect(warnings.some((warning) => warning.includes("Failed to build detailed symbol edges for"))).toBe(false);
    expect(warnings).toContain(
      "Warning: Skipped detailed symbol edges for 1 file(s) because no syntax-tree backend was available.",
    );
    expect(detailed.edges).toEqual([]);

    syntaxTreeAvailable = true;
    const { findReferences } = await import("../src/indexer.js");
    const references = await findReferences(index, {
      file: normalizePath(path.join(root, "legacy.js")),
      line: 1,
      column: 17,
    });
    expect(references.status).toBe("ok");
    if (references.status === "ok") {
      expect(references.references.some((reference) => reference.range.start.line === 1)).toBe(true);
    }
  });

  it("builds the project index without per-file warnings when both tree paths are unavailable", async () => {
    useTypeScriptEngine("native workers");
    const root = await mkTmpDir("cg-index-native-only-");
    await fsp.writeFile(
      path.join(root, "legacy.js"),
      "angular.module('admin').controller('UserCtrl', function UserCtrl($scope) { return $scope; });\n",
      "utf8",
    );

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    vi.resetModules();
    vi.doMock("../src/native/tree-sitter-native.js", async () => {
      const actual = await vi.importActual<typeof import("../src/native/tree-sitter-native.js")>(
        "../src/native/tree-sitter-native.js",
      );
      return {
        ...actual,
        getNativeQueryExecution: vi.fn(() => ({
          results: null,
          fallbackReason: "unavailable",
        })),
        // prepareFileForIndexing calls this combined function (one parse for queries and
        // the tree) rather than getNativeQueryExecution directly; mock it to the same
        // unavailable outcome so this still exercises the same degraded path.
        getNativeExtractionExecution: vi.fn(() => ({
          results: null,
          tree: null,
          fallbackReason: "unavailable",
        })),
        getNativeSyntaxTreeExecution: vi.fn(() => ({
          tree: null,
          fallbackReason: "unavailable",
        })),
      };
    });

    const { buildProjectIndex } = await import("../src/indexer.js");
    const report: BuildReport = { timings: {} };
    const index = await buildProjectIndex(root, { report });
    const warnings = warnSpy.mock.calls.map((call) => String(call[0] ?? ""));
    expect(index.byFile.size).toBe(1);
    expect(index.byFile.get(fileIdentityKey(normalizePath(path.join(root, "legacy.js"))))).toBeDefined();
    expect(report.backend?.parser?.total).toBe(1);
    expect(report.backend?.parser?.byLanguage.js).toBe(1);
    expect(report.backend?.parser?.files).toContainEqual(
      expect.objectContaining({
        file: normalizePath(path.join(root, "legacy.js")),
        languageId: "js",
        nativeFallbackReason: "unavailable",
      }),
    );
    expect(warnings.some((warning) => warning.includes("Warning: Failed to process file"))).toBe(false);
  });

  it("recovers TypeScript imports without loading a non-native parser", async () => {
    const root = await mkTmpDir("cg-ts-imports-native-only-");
    const entryFile = path.join(root, "entry.ts");
    const depFile = path.join(root, "dep.ts");
    const entrySource = ["import value, { helper as alias } from './dep';", "export { helper } from './dep';", ""].join(
      "\n",
    );
    await fsp.writeFile(entryFile, entrySource, "utf8");
    await fsp.writeFile(depFile, ["export default 1;", "export const helper = 2;", ""].join("\n"), "utf8");

    vi.resetModules();
    const { collectImportsForFile } = await import("../src/indexer.js");
    const { supportForFile } = await import("../src/languages.js");
    const support = supportForFile(entryFile);
    expect(support).toBeDefined();

    const imports = await collectImportsForFile(entryFile, root, {
      source: await fsp.readFile(entryFile, "utf8"),
      sup: support!,
    });

    expect(imports).toEqual([
      {
        kind: "default",
        local: "value",
        from: "./dep",
        localRange: rangeForToken(entrySource, "value"),
        resolved: normalizePath(depFile),
        typeOnly: false,
      },
      {
        kind: "named",
        local: "alias",
        imported: "helper",
        from: "./dep",
        explicitAlias: true,
        importedRange: rangeForToken(entrySource, "helper"),
        localRange: rangeForToken(entrySource, "alias"),
        resolved: normalizePath(depFile),
        typeOnly: false,
      },
      // `{ helper as alias }` used to also yield a phantom binding under the original name
      // `helper`, because the no-alias import-specifier pattern matched aliased specifiers too.
      // `export { helper } from './dep'` is tracked as a reexport, not as an import binding.
    ]);
  });

  it("recovers Kotlin alias imports without loading a non-native parser", async () => {
    const root = path.resolve(process.cwd(), "tests", "samples", "kotlin");
    const entryFile = path.join(root, "Aliases.kt");
    const depFile = path.join(root, "utils", "helperFunction.kt");

    vi.resetModules();
    const { collectImportsForFile, parseFile } = await import("../src/indexer.js");
    const parsed = await parseFile(entryFile);
    const imports = await collectImportsForFile(entryFile, root, {
      source: parsed.source,
      sup: parsed.sup,
      ...(parsed.nativeQueries === undefined ? {} : { nativeQueries: parsed.nativeQueries }),
    });

    expect(imports).toEqual([
      {
        kind: "named",
        local: "RenamedUtilityClass",
        imported: "UtilityClass",
        from: "utils.UtilityClass",
        explicitAlias: true,
        importedRange: rangeForToken(parsed.source, "UtilityClass"),
        localRange: rangeForToken(parsed.source, "RenamedUtilityClass"),
        resolved: normalizePath(depFile),
        typeOnly: false,
      },
    ]);
    expect(
      parsed.source.slice(
        rangeForToken(parsed.source, "UtilityClass").start.index,
        rangeForToken(parsed.source, "UtilityClass").end.index,
      ),
    ).toBe("UtilityClass");
    expect(
      parsed.source.slice(
        rangeForToken(parsed.source, "RenamedUtilityClass").start.index,
        rangeForToken(parsed.source, "RenamedUtilityClass").end.index,
      ),
    ).toBe("RenamedUtilityClass");
  });

  it("indexes TypeScript locals and exports without loading a non-native parser", async () => {
    const root = await mkTmpDir("cg-ts-index-native-only-");
    const entryFile = path.join(root, "entry.ts");
    await fsp.writeFile(
      entryFile,
      [
        "export class Service {",
        "  run() {",
        "    return 1;",
        "  }",
        "}",
        "export const helper = () => new Service();",
        "",
      ].join("\n"),
      "utf8",
    );

    vi.resetModules();
    const { buildProjectIndex } = await import("../src/indexer.js");
    const index = await buildProjectIndex(root);
    const moduleIndex = index.byFile.get(fileIdentityKey(normalizePath(entryFile)));

    const method = moduleIndex?.locals.find((entry) => entry.localName === "run");
    expect(moduleIndex?.locals.map((entry) => entry.localName)).toEqual(
      expect.arrayContaining(["Service", "run", "helper"]),
    );
    expect(method?.kind).toBe("function");
    expect(method?.range.start.line).toBe(2);
    expect(moduleIndex?.exports.filter((entry) => entry.type === "local").map((entry) => entry.exportedAs)).toEqual(
      expect.arrayContaining(["Service", "helper"]),
    );
  });

  it("runs TypeScript AST grep without loading a non-native parser", async () => {
    const root = await mkTmpDir("cg-ts-grep-native-only-");
    const entryFile = path.join(root, "entry.ts");
    await fsp.writeFile(
      entryFile,
      ["import { helper } from './dep';", "export const value = helper();", ""].join("\n"),
      "utf8",
    );
    await fsp.writeFile(path.join(root, "dep.ts"), "export function helper() { return 1; }\n", "utf8");

    vi.resetModules();
    const { astGrep } = await import("../src/index.js");
    const hits = await astGrep(root, "(import_statement (string) @mod)", ["**/*.ts"]);

    expect(hits).toEqual([
      expect.objectContaining({
        file: "entry.ts",
        capture: "mod",
        snippet: "'./dep'",
      }),
    ]);
  });
});
