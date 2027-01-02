import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { useTypeScriptEngine } from "../helpers/engine.js";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { C_SUPPORT, CPP_SUPPORT, KOTLIN_SUPPORT, type LanguageSupport } from "../../src/languages.js";
import { collectModuleSpecifiersFromSource } from "../../src/graphs.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildScopeIndexFromSource,
  buildSymbolGraph,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  goToDefinitionById,
  listSymbols,
  resolveExport,
  collectGraph,
} from "../../src/index.js";
import { defNodeId } from "../../src/graphs/symbol-graph.js";
import { collectImpactContext } from "../../src/impact/index.js";
import { collectImportsForFile } from "../../src/indexer.js";
import { collectLocalsAndExportsFromSource } from "../../src/indexer.js";
import type { ExportEntry } from "../../src/indexer/types.js";
import { getNativeQueryExecution } from "../../src/native/tree-sitter-native.js";

import { fileIdentityKey, normalizePath } from "../../src/util/paths.js";
import { buildConsumerAgreementFixture, disposeConsumerAgreementFixture } from "../helpers/consumer-agreement.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../../src/indexer/build-cache.js";
import { WARM_BUILDS, probeAnswers, snapshotOf, warmMatchingCold, writeFiles } from "../helpers/warm-builds.js";
import { runLanguageTests } from "./runner.js";
import type { LanguageTestDefinition } from "./types.js";

function moduleFromSource(file: string, source: string, support: LanguageSupport) {
  const native = getNativeQueryExecution(source, support);
  return collectLocalsAndExportsFromSource(file, source, support, [], { nativeQueries: native.results });
}

type LocalExport = Extract<ExportEntry, { type: "local" }>;

/** Local export rows for one visible C name, in the order `collectLocalsAndExportsFromSource` kept them. */
function localExportsNamed(file: string, source: string, name: string): LocalExport[] {
  return moduleFromSource(file, source, C_SUPPORT).exports.filter(
    (entry): entry is LocalExport => entry.type === "local" && entry.exportedAs === name,
  );
}

function localIdentity(source: string, support: LanguageSupport): string[] {
  return moduleFromSource("probe.c", source, support)
    .locals.map((local) => `${local.kind}:${local.localName}:${local.range.start.index}:${local.range.end.index}`)
    .sort();
}

function collectCFamilyNames(file: string, source: string, support: LanguageSupport) {
  const nativeQueries = getNativeQueryExecution(source, support).results;
  const module = collectLocalsAndExportsFromSource(file, source, support, [], { nativeQueries });
  return {
    exports: module.exports.flatMap((entry) => (entry.type === "local" ? [entry.exportedAs] : [])),
    locals: module.locals.map((entry) => entry.localName),
  };
}

const definition: LanguageTestDefinition = {
  id: "c",
  samples: [
    {
      name: "chunks C structures",
      sourceFile: "c.sample.c",
      exactChunks: [
        { type: "misc", kind: "code", startLine: 1, endLine: 2 },
        { type: "type", kind: "type", name: "MyStruct", startLine: 3, endLine: 6 },
        { type: "struct", kind: "struct", name: "MyStruct", startLine: 3, endLine: 6 },
        { type: "enum", kind: "enum", name: "Status", startLine: 7, endLine: 11 },
        { type: "function", kind: "function", name: "add", startLine: 12, endLine: 15 },
        {
          type: "macro",
          kind: "macro",
          name: "MAX_VALUE",
          startLine: 16,
          endLine: 16,
          text: "#define MAX_VALUE 100\n",
        },
      ],
    },
  ],
  parity: {
    sampleDir: "c",
    exact: {
      dependencyGraph: [
        {
          from: "advanced-use.c",
          to: { type: "file", path: "function-pointers.h" },
        },
        {
          from: "main.c",
          to: { type: "file", path: "helpers.h" },
        },
        {
          from: "main.c",
          to: { type: "file", path: "utils.h" },
        },
      ],
      symbols: [
        {
          file: "advanced.h",
          symbols: [
            { name: "DEFAULT_COUNT", kind: "variable" },
            // Query-driven locals (aligned with C++) index the struct tag and the typedef name.
            { name: "AdvancedOptions", kind: "class" },
            { name: "AdvancedOptions", kind: "type" },
            { name: "count", kind: "variable" },
            { name: "Mode", kind: "type" },
            { name: "MODE_FAST", kind: "variable" },
            { name: "MODE_SLOW", kind: "variable" },
            { name: "run_advanced", kind: "function" },
            { name: "options", kind: "variable" },
          ],
        },
        {
          file: "function-pointers.h",
          symbols: [
            // A function-pointer typedef name is a `type`: the name sits inside a declarator chain,
            // so it used to be classified as a variable by the scope walk.
            { name: "Comparator", kind: "type" },
            { name: "left", kind: "variable" },
            { name: "right", kind: "variable" },
            { name: "AdvancedState", kind: "type" },
            { name: "STATE_READY", kind: "variable" },
            { name: "STATE_DONE", kind: "variable" },
            { name: "compare_values", kind: "function" },
            { name: "left", kind: "variable" },
            { name: "right", kind: "variable" },
          ],
        },
      ],
      references: [
        {
          name: "find references for function-pointer typedef",
          file: "function-pointers.h",
          line: 3,
          column: 15,
          references: [
            { file: "function-pointers.h", line: 3 },
            { file: "advanced-use.c", line: 4 },
          ],
        },
      ],
    },
    goToDefinition: [
      {
        name: "go to definition resolves function-pointer typedef",
        file: "advanced-use.c",
        line: 4,
        column: 3,
        expectedDefinition: { file: "function-pointers.h", line: 3 },
      },
    ],
  },
};

runLanguageTests(definition);

function cFamilyIncludeCaptureTexts(
  source: string,
  support: LanguageSupport,
  kind: "imports" | "importBindings",
): string[] {
  const results = getNativeQueryExecution(source, support).results;
  const matches = kind === "imports" ? results?.imports : results?.importBindings;
  return (matches ?? []).flatMap((match) =>
    match.captures.filter((capture) => capture.name === "from").map((capture) => capture.text),
  );
}

describe("C quoted include resolution and same-file references", () => {
  it("resolves bare and subdirectory quoted includes while preserving explicit and angle forms", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-quoted-includes-"));
    const siblingHeader = path.join(root, "lib.h");
    const nestedHeader = path.join(root, "inc", "lib.h");
    const bareFile = path.join(root, "main-bare.c");
    const nestedFile = path.join(root, "main-subdirectory.c");
    const relativeFile = path.join(root, "main-relative.c");
    const angleFile = path.join(root, "main-angle.c");
    const bareSource = '#include "lib.h"\nint main(void) { return helper(1); }\n';
    const nestedSource = '#include "inc/lib.h"\nint main(void) { return nested_helper(1); }\n';
    const relativeSource = '#include "./lib.h"\nint main(void) { return helper(1); }\n';
    try {
      await mkdir(path.dirname(nestedHeader), { recursive: true });
      await Promise.all([
        writeFile(siblingHeader, "int helper(int a);\n", "utf8"),
        writeFile(nestedHeader, "int nested_helper(int a);\n", "utf8"),
        writeFile(bareFile, bareSource, "utf8"),
        writeFile(nestedFile, nestedSource, "utf8"),
        writeFile(relativeFile, relativeSource, "utf8"),
        writeFile(angleFile, "#include <lib.h>\nint main(void) { return 0; }\n", "utf8"),
      ]);

      const index = await buildProjectIndex(root, { cache: "off" });
      const importTarget = (file: string) => index.byFile.get(fileIdentityKey(file))?.imports[0]?.resolved;
      expect(importTarget(bareFile)).toBe(normalizePath(siblingHeader));
      expect(importTarget(nestedFile)).toBe(normalizePath(nestedHeader));
      expect(importTarget(relativeFile)).toBe(normalizePath(siblingHeader));
      expect(importTarget(angleFile)).toEqual({ external: "<lib.h>" });

      const bareCallColumn = bareSource.split("\n")[1]!.indexOf("helper") + 1;
      const bareGoto = await goToDefinition(index, { file: bareFile, line: 2, column: bareCallColumn });
      expect(bareGoto.status).toBe("ok");
      if (bareGoto.status === "ok") {
        expect(bareGoto.definition.file).toBe(normalizePath(siblingHeader));
        expect(bareGoto.definition.range.start.line).toBe(1);
      }

      const siblingRefs = await findReferences(index, { file: siblingHeader, line: 1, column: 5 });
      expect(siblingRefs.status).toBe("ok");
      if (siblingRefs.status === "ok") {
        expect(
          siblingRefs.references.map((reference) => ({
            file: normalizePath(reference.file),
            line: reference.range.start.line,
            column: reference.range.start.column,
          })),
        ).toEqual(
          expect.arrayContaining([
            { file: normalizePath(siblingHeader), line: 1, column: 5 },
            { file: normalizePath(bareFile), line: 2, column: bareCallColumn },
          ]),
        );
      }

      const nestedCallColumn = nestedSource.split("\n")[1]!.indexOf("nested_helper") + 1;
      const nestedGoto = await goToDefinition(index, { file: nestedFile, line: 2, column: nestedCallColumn });
      expect(nestedGoto.status).toBe("ok");
      if (nestedGoto.status === "ok") {
        expect(nestedGoto.definition.file).toBe(normalizePath(nestedHeader));
        expect(nestedGoto.definition.range.start.line).toBe(1);
      }

      const nestedRefs = await findReferences(index, { file: nestedHeader, line: 1, column: 5 });
      expect(nestedRefs.status).toBe("ok");
      if (nestedRefs.status === "ok") {
        expect(
          nestedRefs.references.map((reference) => ({
            file: normalizePath(reference.file),
            line: reference.range.start.line,
            column: reference.range.start.column,
          })),
        ).toEqual(
          expect.arrayContaining([
            { file: normalizePath(nestedHeader), line: 1, column: 5 },
            { file: normalizePath(nestedFile), line: 2, column: nestedCallColumn },
          ]),
        );
      }

      const relativeCallColumn = relativeSource.split("\n")[1]!.indexOf("helper") + 1;
      const relativeGoto = await goToDefinition(index, { file: relativeFile, line: 2, column: relativeCallColumn });
      expect(relativeGoto.status).toBe("ok");
      if (relativeGoto.status === "ok") {
        expect(relativeGoto.definition.file).toBe(normalizePath(siblingHeader));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not resolve an identifier include macro to a sibling decoy file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-include-macro-decoy-"));
    const decoy = path.join(root, "HEADER");
    const file = path.join(root, "main.c");
    const source = ['#define HEADER "x.h"', "#include HEADER", "int main(void) { return 0; }", ""].join("\n");
    try {
      await writeFile(decoy, "int decoy(void);\n", "utf8");
      await writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const imports = index.byFile.get(fileIdentityKey(file))?.imports ?? [];
      expect(imports.map((entry) => entry.from)).toEqual(["HEADER"]);
      expect(imports.map((entry) => entry.resolved)).toEqual([{ external: "HEADER" }]);
      expect(imports.map((entry) => entry.resolved)).not.toContain(normalizePath(decoy));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("classifies a quoted and a macro include of the same text per occurrence", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-include-form-per-occurrence-"));
    const header = path.join(root, "HEADER");
    const file = path.join(root, "main.c");
    const source = ['#include "HEADER"', "#include HEADER", "int main(void) { return 0; }", ""].join("\n");
    try {
      await writeFile(header, "int decoy(void);\n", "utf8");
      await writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const imports = index.byFile.get(fileIdentityKey(file))?.imports ?? [];
      expect(imports.map((entry) => entry.from)).toEqual(["HEADER", "HEADER"]);
      expect(imports.map((entry) => entry.resolved)).toEqual([normalizePath(header), { external: "HEADER" }]);

      const fileEdges = index.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(file));
      expect(fileEdges).toContainEqual(expect.objectContaining({ to: { type: "file", path: normalizePath(header) } }));
      expect(fileEdges).toContainEqual(expect.objectContaining({ to: { type: "external", name: "HEADER" } }));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["c", "cpp"] as const)("preserves both %s include forms across a disk-cache rebuild", async (language) => {
    const root = await mkdtemp(path.join(os.tmpdir(), `cg-${language}-include-cache-`));
    const file = path.join(root, "src", `main.${language}`);
    const header = path.join(root, "src", "x.h");
    const lines = ["#include <x.h>", '#include "x.h"', "int main(void) { return x(); }", ""];
    const angleRaw = "<x.h>";
    const includeEdges = (index: Awaited<ReturnType<typeof buildProjectIndex>>) =>
      index.graph.edges
        .filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(file))
        .map((edge) => ({ raw: edge.raw, includeForm: edge.includeForm, to: edge.to }));
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, lines.join("\n"), "utf8");
      const initial = await buildProjectIndexIncremental(root, { cache: "disk" });
      await writeFile(header, "int x(void);\n", "utf8");
      const warm = await buildProjectIndexIncremental(root, { cache: "disk" });
      const cold = await buildProjectIndex(root, { cache: "off" });
      expect({ initial: includeEdges(initial), warm: includeEdges(warm) }).toEqual({
        initial: [
          { raw: angleRaw, includeForm: "angle", to: { type: "external", name: angleRaw } },
          { raw: "x.h", includeForm: "literal", to: { type: "external", name: "x.h" } },
        ],
        warm: includeEdges(cold),
      });
      expect(includeEdges(warm)).toEqual([
        { raw: angleRaw, includeForm: "angle", to: { type: "external", name: angleRaw } },
        { raw: "x.h", includeForm: "literal", to: { type: "file", path: normalizePath(header) } },
      ]);
      for (const line of [1, 2]) {
        const column = lines[line - 1]!.indexOf("x.h") + 1;
        expect(await goToDefinition(warm, { file, line, column })).toEqual(
          await goToDefinition(cold, { file, line, column }),
        );
      }
      const column = lines[2]!.indexOf("x()") + 1;
      expect(await goToDefinition(warm, { file, line: 3, column })).toMatchObject({
        status: "ok",
        definition: { file: normalizePath(header) },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps both include forms in the collected file graph", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-include-graph-"));
    const file = normalizePath(path.join(root, "src", "main.c"));
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, '#include <x.h>\n#include "x.h"\nint main(void) { return 0; }\n', "utf8");
      const graph = await collectGraph(root, [file]);
      expect(graph.edges.map((edge) => edge.includeForm).sort()).toEqual(["angle", "literal"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves an angle include through resolution hints and keeps it external without them", async () => {
    const hintRoot = await mkdtemp(path.join(os.tmpdir(), "cg-c-angle-hints-"));
    const plainRoot = await mkdtemp(path.join(os.tmpdir(), "cg-c-angle-no-hints-"));
    try {
      const hintDir = path.join(hintRoot, "include");
      const hintHeader = path.join(hintDir, "lib.h");
      const hintFile = path.join(hintRoot, "main.c");
      const source = "#include <lib.h>\nint main(void) { return helper(1); }\n";
      await mkdir(hintDir, { recursive: true });
      await writeFile(hintHeader, "int helper(int a);\n", "utf8");
      await writeFile(hintFile, source, "utf8");

      const index = await buildProjectIndex(hintRoot, { cache: "off", graph: { resolutionHints: ["include"] } });
      expect(index.byFile.get(fileIdentityKey(hintFile))?.imports[0]?.resolved).toBe(normalizePath(hintHeader));
      expect(
        index.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(hintFile)),
      ).toContainEqual(expect.objectContaining({ to: { type: "file", path: normalizePath(hintHeader) } }));

      const callColumn = source.split("\n")[1]!.indexOf("helper") + 1;
      const gotoResult = await goToDefinition(index, { file: hintFile, line: 2, column: callColumn });
      expect(gotoResult.status).toBe("ok");
      if (gotoResult.status === "ok") {
        expect(gotoResult.definition.file).toBe(normalizePath(hintHeader));
      }
      const refs = await findReferences(index, { file: hintHeader, line: 1, column: 5 });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(refs.references.map((reference) => normalizePath(reference.file))).toEqual(
          expect.arrayContaining([normalizePath(hintHeader), normalizePath(hintFile)]),
        );
      }

      const plainFile = path.join(plainRoot, "main.c");
      await writeFile(plainFile, source, "utf8");
      const plainIndex = await buildProjectIndex(plainRoot, { cache: "off" });
      expect(plainIndex.byFile.get(fileIdentityKey(plainFile))?.imports[0]?.resolved).toEqual({ external: "<lib.h>" });
      expect(
        plainIndex.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(plainFile)),
      ).toContainEqual(expect.objectContaining({ to: { type: "external", name: "<lib.h>" } }));
    } finally {
      await rm(hintRoot, { recursive: true, force: true });
      await rm(plainRoot, { recursive: true, force: true });
    }
  });

  it("resolves a quoted extensionless include to the exact sibling file and not a same-stem script", async () => {
    const hitRoot = await mkdtemp(path.join(os.tmpdir(), "cg-c-quoted-config-hit-"));
    const missRoot = await mkdtemp(path.join(os.tmpdir(), "cg-c-quoted-config-miss-"));
    try {
      const configFile = path.join(hitRoot, "config");
      const hitFile = path.join(hitRoot, "main.c");
      await writeFile(configFile, "int cfg(void);\n", "utf8");
      await writeFile(hitFile, '#include "config"\nint main(void) { return 0; }\n', "utf8");
      const hitIndex = await buildProjectIndex(hitRoot, { cache: "off" });
      expect(hitIndex.byFile.get(fileIdentityKey(hitFile))?.imports[0]?.resolved).toBe(normalizePath(configFile));

      const missFile = path.join(missRoot, "main.c");
      const tsDecoy = path.join(missRoot, "config.ts");
      const jsDecoy = path.join(missRoot, "config.js");
      await writeFile(tsDecoy, "export const decoy = 1;\n", "utf8");
      await writeFile(jsDecoy, "export const decoy = 2;\n", "utf8");
      await writeFile(missFile, '#include "config"\nint main(void) { return 0; }\n', "utf8");
      const missIndex = await buildProjectIndex(missRoot, { cache: "off" });
      const resolved = missIndex.byFile.get(fileIdentityKey(missFile))?.imports[0]?.resolved;
      expect(resolved).toEqual({ external: "config" });
      expect(resolved).not.toBe(normalizePath(tsDecoy));
      expect(resolved).not.toBe(normalizePath(jsDecoy));
    } finally {
      await rm(hitRoot, { recursive: true, force: true });
      await rm(missRoot, { recursive: true, force: true });
    }
  });

  it("keeps an unresolved quoted include external when hints, workspace, and node_modules could bind decoys", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-quoted-config-decoys-"));
    try {
      const file = path.join(root, "main.c");
      await writeFile(file, '#include "config"\nint main(void) { return 0; }\n', "utf8");
      await writeFile(path.join(root, "config.ts"), "export const decoy = 1;\n", "utf8");
      await mkdir(path.join(root, "config"), { recursive: true });
      await writeFile(path.join(root, "config", "index.ts"), "export const decoy = 2;\n", "utf8");
      await mkdir(path.join(root, "node_modules", "config"), { recursive: true });
      await writeFile(
        path.join(root, "node_modules", "config", "package.json"),
        JSON.stringify({ name: "config", main: "index.ts" }),
        "utf8",
      );
      await writeFile(path.join(root, "node_modules", "config", "index.ts"), "export const decoy = 3;\n", "utf8");
      await writeFile(
        path.join(root, "package.json"),
        JSON.stringify({ private: true, workspaces: ["packages/*"] }),
        "utf8",
      );
      await mkdir(path.join(root, "packages", "config"), { recursive: true });
      await writeFile(
        path.join(root, "packages", "config", "package.json"),
        JSON.stringify({ name: "config", main: "index.ts" }),
        "utf8",
      );
      await writeFile(path.join(root, "packages", "config", "index.ts"), "export const decoy = 4;\n", "utf8");

      const index = await buildProjectIndex(root, {
        cache: "off",
        graph: { resolutionHints: ["."], resolveNodeModules: true },
      });
      const resolved = index.byFile.get(fileIdentityKey(file))?.imports[0]?.resolved;
      expect(resolved).toEqual({ external: "config" });
      const fileEdges = index.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(file));
      expect(fileEdges).toContainEqual(expect.objectContaining({ to: { type: "external", name: "config" } }));
      expect(fileEdges.some((edge) => edge.to.type === "file")).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a quoted include through an exact file in a configured include root", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-quoted-config-hint-"));
    try {
      const includeDir = path.join(root, "include");
      const hintFile = path.join(includeDir, "config");
      const file = path.join(root, "main.c");
      await mkdir(includeDir, { recursive: true });
      await writeFile(hintFile, "int cfg(void);\n", "utf8");
      await writeFile(file, '#include "config"\nint main(void) { return 0; }\n', "utf8");

      const index = await buildProjectIndex(root, { cache: "off", graph: { resolutionHints: ["include"] } });
      expect(index.byFile.get(fileIdentityKey(file))?.imports[0]?.resolved).toBe(normalizePath(hintFile));
      const fileEdges = index.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(file));
      expect(fileEdges).toContainEqual(
        expect.objectContaining({ to: { type: "file", path: normalizePath(hintFile) } }),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("attaches C calls to one enclosing function binding despite a local decoy", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-same-file-refs-"));
    const file = path.join(root, "main.c");
    const source = [
      "int helper(void) { return 1; }",
      "int run(void) { return helper(); }",
      "int decoy_host(void) {",
      "  int helper = 2;",
      "  return helper;",
      "}",
      "",
    ].join("\n");
    try {
      await writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const scope = buildScopeIndexFromSource(file, source, C_SUPPORT);
      const functionBindings = scope.all.filter((binding) => binding.kind === "function");
      expect(functionBindings.map((binding) => binding.def?.start.index).sort((left, right) => left! - right!)).toEqual(
        [source.indexOf("helper"), source.indexOf("run"), source.indexOf("decoy_host")].sort(
          (left, right) => left - right,
        ),
      );

      const callColumn = source.split("\n")[1]!.indexOf("helper") + 1;
      const gotoResult = await goToDefinition(index, { file, line: 2, column: callColumn });
      expect(gotoResult.status).toBe("ok");
      if (gotoResult.status === "ok") {
        expect(gotoResult.definition.range.start.line).toBe(1);
        expect(gotoResult.definition.range.start.column).toBe(5);
      }

      const refs = await findReferences(index, { file, line: 1, column: 5 });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(
          refs.references.map((reference) => ({
            file: normalizePath(reference.file),
            line: reference.range.start.line,
            column: reference.range.start.column,
          })),
        ).toEqual([
          { file: normalizePath(file), line: 1, column: 5 },
          { file: normalizePath(file), line: 2, column: callColumn },
        ]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps parameters navigable after the function name registers in the enclosing scope", async () => {
    // The declarator chain that carries a C function name also carries its parameter list, so a
    // fix that hides `function_declarator` from the child walk silently drops every parameter
    // binding while function-name references keep working.
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-parameter-scope-"));
    const file = path.join(root, "main.c");
    const source = ["int helper(int value) {", "  return value + 1;", "}", ""].join("\n");
    try {
      await writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const scope = buildScopeIndexFromSource(file, source, C_SUPPORT);
      expect(scope.all.filter((binding) => binding.kind === "param").map((binding) => binding.name)).toEqual(["value"]);

      const useColumn = source.split("\n")[1]!.indexOf("value") + 1;
      const gotoResult = await goToDefinition(index, { file, line: 2, column: useColumn });
      expect(gotoResult.status).toBe("ok");
      if (gotoResult.status === "ok") {
        expect(gotoResult.definition.range.start.line).toBe(1);
        expect(gotoResult.definition.localName).toBe("value");
      }

      const refs = await findReferences(index, { file, line: 1, column: source.indexOf("value") + 1 });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(refs.references.map((reference) => reference.range.start.line)).toEqual([1, 2]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C native queries", () => {
  it("keeps literal and identifier includes and rejects function-like include macros", async () => {
    const isolatedMacro = '#include MACRO("x.h")\n#define HAS_FOO 1\n';
    expect(cFamilyIncludeCaptureTexts(isolatedMacro, C_SUPPORT, "imports")).toEqual([]);
    expect(cFamilyIncludeCaptureTexts(isolatedMacro, C_SUPPORT, "importBindings")).toEqual([]);

    const source = [
      '#include "x.h"',
      "#include <stdio.h>",
      "#include HEADER",
      '#include MACRO("x.h")',
      "int keep(void) { return 1; }",
      "",
    ].join("\n");
    const expectedCaptures = ['"x.h"', "<stdio.h>", "HEADER"];
    const expectedSpecs = ["x.h", "<stdio.h>", "HEADER"];

    for (const support of [C_SUPPORT, CPP_SUPPORT]) {
      const imports = cFamilyIncludeCaptureTexts(source, support, "imports");
      const froms = cFamilyIncludeCaptureTexts(source, support, "importBindings");
      expect(imports).toEqual(expectedCaptures);
      expect(froms).toEqual(expectedCaptures);
      expect(imports).not.toContain("keep(void)");
      expect(froms).not.toContain("keep(void)");
      expect(collectModuleSpecifiersFromSource(support, source).map((entry) => entry.spec)).toEqual(expectedSpecs);
    }

    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-include-forms-"));
    const file = path.join(root, "probe.c");
    try {
      await writeFile(file, source, "utf8");
      const imports = await collectImportsForFile(file, root, { source, sup: C_SUPPORT });
      expect(imports.map((entry) => entry.from)).toEqual(expectedSpecs);
      expect(imports.map((entry) => entry.kind)).toEqual(["star", "star", "star"]);
      expect(imports.map((entry) => entry.from)).not.toContain("keep(void)");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("exports only external non-static file-scope declarations", () => {
    // The exports query is intentionally unanchored so include-guarded headers still match; the
    // function-body filter is `exportScopeBlockers`, so this has to be asserted end to end.
    const source = [
      "#ifndef DEMO_H",
      "#define DEMO_H",
      "static int helper;",
      "static int helper_fn(void) { return 0; }",
      "int top;",
      "int f() { int sum = 0; return sum; }",
      "int static_count = 1;",
      "int ready(void) { static int once = 0; return once; }",
      "#endif",
      "",
    ].join("\n");
    const exported = moduleFromSource("probe.c", source, C_SUPPORT)
      .exports.flatMap((entry) => (entry.type === "local" ? [entry.exportedAs] : []))
      .sort();

    expect(exported).toEqual(["DEMO_H", "f", "ready", "static_count", "top"]);
    expect(exported).not.toContain("helper");
    expect(exported).not.toContain("helper_fn");
  });
});

describe("C export de-duplication", () => {
  it("keeps same-spelled struct tag and typedef exports distinct", () => {
    const source = "struct Item { int value; };\ntypedef struct Item Item;\n";
    const exports = localExportsNamed("item.h", source, "Item");
    // The tag declaration on line 1 and the typedef alias on line 2 are separate C symbols.
    expect(exports.map((entry) => [entry.target.kind, entry.target.range.start.index]).sort()).toEqual([
      ["class", 7],
      ["type", 48],
    ]);
  });

  it("keeps an inline typedef struct tag and alias distinct", () => {
    const source = "typedef struct X { int v; } X;\n";
    const exports = localExportsNamed("once.c", source, "X");
    expect(exports.map((entry) => entry.target.kind).sort()).toEqual(["class", "type"]);
  });

  it("collapses a repeated struct tag reference onto its declaration", () => {
    const source = "struct Quad { int a; };\nstruct Quad value;\n";
    const exports = localExportsNamed("dup.c", source, "Quad");
    expect(exports).toHaveLength(1);
    expect(exports[0]!.target.kind).toBe("class");
    expect(exports[0]!.target.range.start.index).toBe(7);
  });

  it("collapses enum tag references without collapsing a same-spelled typedef", () => {
    const source = "enum Color { RED };\nenum Color color;\ntypedef enum Color Color;\n";
    const exports = localExportsNamed("color.h", source, "Color");
    expect(exports.map((entry) => entry.target.range.start.line).sort((a, b) => a - b)).toEqual([1, 3]);
  });

  it("keeps nested typedef declarators separate from same-spelled tags", () => {
    const source = [
      "struct Pointer { int value; };",
      "typedef struct Pointer *Pointer;",
      "struct Callback { int value; };",
      "typedef int (*Callback)(int);",
      "struct Array { int value; };",
      "typedef struct Array Array[3];",
    ].join("\n");
    const module = moduleFromSource("declarators.h", source, C_SUPPORT);
    expect(
      module.exports
        .flatMap((entry) =>
          entry.type === "local" && entry.target.kind === "type"
            ? [[entry.exportedAs, entry.target.range.start.line]]
            : [],
        )
        .sort(),
    ).toEqual([
      ["Array", 6],
      ["Callback", 4],
      ["Pointer", 2],
    ]);
  });

  it("collapses a C function prototype and definition onto one entity", () => {
    const source = "int pick(int value);\nint pick(int value) { return value; }\n";
    const exports = localExportsNamed("pick.h", source, "pick");
    expect(exports).toHaveLength(1);
    expect(exports[0]!.target.kind).toBe("function");
  });

  it("keeps tags separate from typedefs and other ordinary names", () => {
    const source = [
      "struct X { int a; };",
      "void X(void) {}",
      "int Y;",
      "struct Y { int b; };",
      "typedef int Z;",
      "struct Z { int c; };",
      "",
    ].join("\n");
    expect(
      localExportsNamed("namespaces.h", source, "X")
        .map((entry) => entry.target.kind)
        .sort(),
    ).toEqual(["class", "function"]);
    expect(
      localExportsNamed("namespaces.h", source, "Y")
        .map((entry) => entry.target.kind)
        .sort(),
    ).toEqual(["class", "variable"]);
    expect(
      localExportsNamed("namespaces.h", source, "Z")
        .map((entry) => entry.target.kind)
        .sort(),
    ).toEqual(["class", "type"]);
  });
});

describe("C vs C++ query-driven locals", () => {
  it("indexes the same locals for a representative C translation unit parsed as C or C++", () => {
    const source = [
      "#define MAX 8",
      "#define ADD(a, b) ((a) + (b))",
      "typedef struct Point { int x; int y; } Point;",
      "enum Color { RED, GREEN };",
      "int global_count;",
      "int add(int left, int right) { int sum = left + right; return sum; }",
    ].join("\n");
    expect(localIdentity(source, C_SUPPORT)).toEqual(localIdentity(source, CPP_SUPPORT));
  });

  it("follows nested typedef declarators without indexing parameter type uses", () => {
    const source = [
      "typedef int **PP;",
      "typedef int Vector[8];",
      "typedef int (*Handlers[])(int);",
      "typedef PP (*Factory)(Vector value);",
    ].join("\n");
    for (const support of [C_SUPPORT, CPP_SUPPORT]) {
      const mod = moduleFromSource("types.h", source, support);
      const aliases = mod.locals.filter((local) => local.kind === "type");
      expect(aliases.map((local) => local.localName).sort()).toEqual(["Factory", "Handlers", "PP", "Vector"]);
      expect(aliases.map((local) => source.slice(local.range.start.index, local.range.end.index))).toEqual(
        aliases.map((local) => local.localName),
      );
      expect(mod.exports.flatMap((entry) => (entry.type === "local" ? [entry.exportedAs] : [])).sort()).toEqual([
        "Factory",
        "Handlers",
        "PP",
        "Vector",
      ]);
    }
  });

  it("exports the same header prototypes, globals, and structs as C++", () => {
    const source = "void prototype(int value);\nint counter;\nstruct Pair { int a; };";
    const cNames = collectCFamilyNames("probe.h", source, C_SUPPORT);
    const cppNames = collectCFamilyNames("probe.hpp", source, CPP_SUPPORT);

    expect(cNames.exports).toEqual(expect.arrayContaining(["prototype", "counter", "Pair"]));
    expect(cppNames.exports).toEqual(expect.arrayContaining(["prototype", "counter", "Pair"]));
    expect(cNames.locals).toEqual(expect.arrayContaining(["prototype", "counter", "Pair"]));
    expect(cppNames.locals).toEqual(expect.arrayContaining(["prototype", "counter", "Pair"]));
    expect([...cNames.exports].sort()).toEqual([...cppNames.exports].sort());
  });

  it("exports include-guarded declarations", () => {
    const source = "struct Pair { int a; };\nenum Mode { ON };\n#ifndef GUARD_H\nint guarded;\n#endif";
    const names = collectCFamilyNames("probe.h", source, C_SUPPORT);

    expect(names.exports).toEqual(expect.arrayContaining(["Pair", "Mode", "ON", "guarded"]));
    expect(names.exports.filter((name) => name === "guarded")).toEqual(["guarded"]);
    expect(names.locals).toEqual(expect.arrayContaining(["Pair", "Mode", "ON", "guarded"]));
    expect(names.exports).not.toContain("a");
  });

  it("keeps nested struct tags local while the outer struct stays exported", () => {
    const names = collectCFamilyNames("probe.h", "struct Outer { struct Inner { int x; }; };", C_SUPPORT);
    expect(names.exports).toEqual(expect.arrayContaining(["Outer"]));
    expect(names.exports).not.toContain("Inner");
    expect(names.exports).not.toContain("x");
    expect(names.locals).toEqual(expect.arrayContaining(["Outer", "Inner", "x"]));
  });
});

describe("export de-duplication for shadowed Kotlin vals", () => {
  it("keeps one export row when two patterns resolve to the same local", () => {
    const source = [
      "class Holder {",
      "    val name = 1",
      "    fun f() {",
      "        val name = 2",
      "    }",
      "}",
      "",
    ].join("\n");
    const exports = moduleFromSource("shadow.kt", source, KOTLIN_SUPPORT).exports.filter(
      (entry) => entry.type === "local" && entry.exportedAs === "name",
    );
    expect(exports).toHaveLength(1);
    expect(exports[0]).toMatchObject({ type: "local", exportedAs: "name" });
    if (exports[0]?.type === "local") {
      expect(exports[0].target.range.start.line).toBe(2);
    }
  });
});

describe("C native query exports", () => {
  it("keeps typedef and function-pointer typedef names from declarator captures", () => {
    const source = [
      "typedef int **PP;",
      "typedef int Vector[8];",
      "typedef int (*Handlers[])(int);",
      "typedef PP (*Factory)(Vector value);",
      "typedef int (*Comparator)(int, int);",
      "typedef int X;",
      "typedef int 名;",
      "typedef int (* /* note */ 回调)(int);",
    ].join("\n");
    const module = moduleFromSource("types.h", source, C_SUPPORT);
    const typeNames = (mod: ReturnType<typeof moduleFromSource>) =>
      mod.locals
        .filter((local) => local.kind === "type")
        .map((local) => `${local.localName}:${local.range.start.index}:${local.range.end.index}`)
        .sort();
    expect(typeNames(module)).toEqual([
      expect.stringMatching(/^Comparator:/),
      expect.stringMatching(/^Factory:/),
      expect.stringMatching(/^Handlers:/),
      expect.stringMatching(/^PP:/),
      expect.stringMatching(/^Vector:/),
      expect.stringMatching(/^X:/),
      expect.stringMatching(/^名:/),
      expect.stringMatching(/^回调:/),
    ]);
    expect(
      source.slice(
        module.locals.find((local) => local.localName === "Comparator")!.range.start.index!,
        module.locals.find((local) => local.localName === "Comparator")!.range.end.index!,
      ),
    ).toBe("Comparator");
  });

  it("excludes function-local declarations while keeping include-guard and file-scope exports", () => {
    const source = [
      "#ifndef DEMO_H",
      "#define DEMO_H",
      "static int helper;",
      "static int helper_fn(void) { return 0; }",
      "int /* static is only a comment */ top;",
      "int f() { int hidden; struct Inner { int x; }; return hidden; }",
      "int static_count = 1;",
      "int ready(void) { static int once = 0; return once; }",
      "#endif",
      "",
    ].join("\n");
    const exports = moduleFromSource("probe.c", source, C_SUPPORT)
      .exports.flatMap((entry) => (entry.type === "local" ? [entry.exportedAs] : []))
      .sort();
    expect(exports).toEqual(["DEMO_H", "f", "ready", "static_count", "top"]);
    expect(exports).not.toContain("hidden");
    expect(exports).not.toContain("Inner");
    expect(exports).not.toContain("once");
    expect(exports).not.toContain("helper");
    expect(exports).not.toContain("helper_fn");
  });

  it("keeps qualified C++ namespace members from native captures", () => {
    const source =
      "namespace N { int ns_val; }\nint top;\nint f() { int hidden; return hidden; }\nauto run = []() { struct Local {}; int lambda_hidden; return 0; };\n";
    const exports = moduleFromSource("probe.hpp", source, CPP_SUPPORT)
      .exports.flatMap((entry) => (entry.type === "local" ? [entry.exportedAs] : []))
      .sort();
    expect(exports).toEqual(expect.arrayContaining(["N", "N::ns_val", "top", "f"]));
    expect(exports).not.toContain("hidden");
    expect(exports).not.toContain("Local");
    expect(exports).not.toContain("lambda_hidden");
    expect(exports).toContain("run");
  });
});

describe("C function redeclarations", () => {
  it("shares call occurrences between a function prototype and definition", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-prototype-references-"));
    try {
      const file = path.join(root, "probe.c").replace(/\\/g, "/");
      const source = [
        "int add(int left, int right);",
        "",
        "int run(void) {",
        "  return add(1, 2);",
        "}",
        "",
        "int add(int left, int right) {",
        "  return left + right;",
        "}",
        "",
      ].join("\n");
      await writeFile(file, source, "utf8");
      const nestedFile = normalizePath(path.join(root, "nested.c"));
      const definitionFile = normalizePath(path.join(root, "definition.h"));
      const decoyFile = normalizePath(path.join(root, "decoy.c"));
      await Promise.all([
        writeFile(path.join(root, "one.h"), "int nested(void);\n"),
        writeFile(path.join(root, "two.h"), "int nested(void);\n"),
        writeFile(path.join(root, "forwards.h"), '#include "one.h"\n#include "two.h"\n'),
        writeFile(definitionFile, "int nested(void) { return 1; }\n"),
        writeFile(path.join(root, "outer.h"), '#include "forwards.h"\n#include "definition.h"\n'),
        writeFile(decoyFile, "int nested(void) { return 2; }\n"),
        writeFile(nestedFile, '#include "outer.h"\nint use(void) { return nested(); }\n'),
      ]);
      const index = await buildProjectIndex(root, { cache: "off" });

      const prototypeReferences = await findReferences(index, { file, line: 1, column: 5 });
      expect(prototypeReferences.status).toBe("ok");
      if (prototypeReferences.status === "ok") {
        expect(prototypeReferences.references.map((reference) => reference.range.start.line).sort()).toEqual([1, 4, 7]);
        expect(prototypeReferences.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      }

      const definitionReferences = await findReferences(index, { file, line: 7, column: 5 });
      expect(definitionReferences.status).toBe("ok");
      if (definitionReferences.status === "ok") {
        expect(definitionReferences.references.map((reference) => reference.range.start.line).sort()).toEqual([
          1, 4, 7,
        ]);
        expect(definitionReferences.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      }
      const nestedGoto = await goToDefinition(index, {
        file: nestedFile,
        line: 2,
        column: "int use(void) { return nested(); }".indexOf("nested") + 1,
      });
      expect(nestedGoto.status).toBe("ok");
      if (nestedGoto.status === "ok") expect(nestedGoto.definition.file).toBe(definitionFile);
      const graph = await buildSymbolGraphDetailed(index);
      expect(
        graph.edges
          .filter((edge) => edge.label === "calls" && edge.site?.file === nestedFile)
          .map((edge) => graph.nodes.get(edge.to)?.file),
      ).toEqual([definitionFile]);

      for (const [target, expectedLines] of [
        [definitionFile, [2]],
        [decoyFile, []],
      ] as const) {
        const result = await findReferences(index, { file: target, line: 1, column: 5 });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error(`Expected references for ${target}`);
        expect(
          result.references
            .filter((reference) => reference.file === nestedFile)
            .map((reference) => reference.range.start.line),
        ).toEqual(expectedLines);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps C references unchanged for a definition that includes a C++-parsed header", async () => {
    useTypeScriptEngine("a C or C++ function that several files declare");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-cpp-header-references-"));
    try {
      const file = normalizePath(path.join(root, "api.c"));
      await Promise.all([
        writeFile(path.join(root, "api.hpp"), "int area(int width);\n", "utf8"),
        writeFile(
          file,
          '#include "api.hpp"\nint area(int width) { return width; }\nint use(void) { return area(1); }\n',
          "utf8",
        ),
        writeFile(path.join(root, "client.c"), '#include "api.hpp"\nint client(void) { return area(2); }\n', "utf8"),
      ]);
      const index = await buildProjectIndex(root, { cache: "off" });
      const refs = await findReferences(index, { file, line: 2, column: 5 });
      if (refs.status !== "ok") throw new Error("Expected references to the C definition");
      expect(refs.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      expect(refs.references.map((ref) => [path.basename(ref.file), ref.range.start.line])).toEqual([
        ["api.c", 2],
        ["api.c", 3],
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("shares C++ redeclaration occurrences", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-cpp-redeclaration-references-"));
    try {
      const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
      const source = [
        "int add(int left, int right);",
        "int helper(void) { return add(1, 2); }",
        "int add(int left, int right) { return left + right; }",
        "int run(void) { return add(3, 4); }",
        "",
      ].join("\n");
      await writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });

      const prototypeReferences = await findReferences(index, { file, line: 1, column: 5 });
      expect(prototypeReferences.status).toBe("ok");
      if (prototypeReferences.status === "ok") {
        expect(prototypeReferences.references.map((reference) => reference.range.start.line)).toEqual([1, 2, 3, 4]);
        expect(prototypeReferences.referenceCoverage).toEqual({
          scope: "indexed_candidates",
          state: "complete",
        });
      }

      const definitionReferences = await findReferences(index, { file, line: 3, column: 5 });
      expect(definitionReferences.status).toBe("ok");
      if (definitionReferences.status === "ok") {
        expect(definitionReferences.references.map((reference) => reference.range.start.line)).toEqual([1, 2, 3, 4]);
        expect(definitionReferences.referenceCoverage).toEqual({
          scope: "indexed_candidates",
          state: "complete",
        });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("assigns same-file C++ overload calls by callable shape", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-cpp-overload-references-"));
    try {
      const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
      const source = [
        "int pick();",
        "int pick(int value);",
        "int zero(void) { return pick(); }",
        "int one(void) { return pick(1); }",
        "",
      ].join("\n");
      await writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const zeroArityReferences = await findReferences(index, { file, line: 1, column: 5 });
      const oneArityReferences = await findReferences(index, { file, line: 2, column: 5 });
      expect(zeroArityReferences.status).toBe("ok");
      expect(oneArityReferences.status).toBe("ok");
      if (zeroArityReferences.status === "ok" && oneArityReferences.status === "ok") {
        expect([
          zeroArityReferences.references.map((reference) => reference.range.start.line),
          oneArityReferences.references.map((reference) => reference.range.start.line),
        ]).toEqual([
          [1, 3],
          [2, 4],
        ]);
        expect(zeroArityReferences.referenceCoverage).toEqual({
          scope: "indexed_candidates",
          state: "complete",
        });
        expect(oneArityReferences.referenceCoverage).toEqual({
          scope: "indexed_candidates",
          state: "complete",
        });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C tag and typedef namespaces", () => {
  it("sends tag-form and bare uses of same-spelled names to separate declarations", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-tag-typedef-namespaces-"));
    try {
      const header = path.join(root, "api.h").replace(/\\/g, "/");
      const consumer = path.join(root, "main.c").replace(/\\/g, "/");
      // Tags and typedefs share spellings, so every declaration sits on its own line and every
      // namespace mistake shows up as a wrong line or a wrong reference set.
      const headerLines = [
        "struct Item { int value; };",
        "typedef struct Item Item;",
        "union Value { int raw; };",
        "typedef union Value Value;",
        "enum Color { COLOR_RED };",
        "typedef enum Color Color;",
        "",
        "struct Item header_item_tag;",
        "Item header_item_alias;",
        "union Value header_value_tag;",
        "Value header_value_alias;",
        "enum Color header_color_tag;",
        "Color header_color_alias;",
        "",
      ];
      const consumerLines = [
        '#include "api.h"',
        "struct Item consumer_item_tag;",
        "Item consumer_item_alias;",
        "union Value consumer_value_tag;",
        "Value consumer_value_alias;",
        "enum Color consumer_color_tag;",
        "Color consumer_color_alias;",
        "int touch(void) {",
        "  int Item = 0;",
        "  struct Item shadow_item_tag;",
        "  return Item;",
        "}",
        "",
      ];
      await writeFile(header, headerLines.join("\n"), "utf8");
      await writeFile(consumer, consumerLines.join("\n"), "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });

      const tokenColumn = (lines: readonly string[], line: number, token: string, occurrence = 0): number => {
        const text = lines[line - 1]!;
        let at = -1;
        for (let seen = 0; seen <= occurrence; seen += 1) {
          at = text.indexOf(token, at + 1);
        }
        return at + 1;
      };
      const names: ReadonlyArray<{
        name: string;
        tagLine: number;
        typedefLine: number;
        headerTagUseLine: number;
        headerAliasUseLine: number;
        consumerTagLine: number;
        consumerAliasLine: number;
        shadowTagLine?: number;
      }> = [
        {
          name: "Item",
          tagLine: 1,
          typedefLine: 2,
          headerTagUseLine: 8,
          headerAliasUseLine: 9,
          consumerTagLine: 2,
          consumerAliasLine: 3,
          shadowTagLine: 10,
        },
        {
          name: "Value",
          tagLine: 3,
          typedefLine: 4,
          headerTagUseLine: 10,
          headerAliasUseLine: 11,
          consumerTagLine: 4,
          consumerAliasLine: 5,
        },
        {
          name: "Color",
          tagLine: 5,
          typedefLine: 6,
          headerTagUseLine: 12,
          headerAliasUseLine: 13,
          consumerTagLine: 6,
          consumerAliasLine: 7,
        },
      ];

      const expectDefinitionAt = async (
        file: string,
        lines: readonly string[],
        line: number,
        token: string,
        occurrence: number,
        expectedFile: string,
        expectedLine: number,
        expectedColumn: number,
      ): Promise<void> => {
        const result = await goToDefinition(index, {
          file,
          line,
          column: tokenColumn(lines, line, token, occurrence),
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Expected a definition");
        expect(normalizePath(result.definition.file)).toBe(normalizePath(expectedFile));
        expect(result.definition.range.start.line).toBe(expectedLine);
        expect(result.definition.range.start.column).toBe(expectedColumn);
      };

      // Tag syntax targets the tag declaration and a bare name targets the typedef, in the
      // declaring header itself and through the include alike.
      for (const kind of names) {
        const tagColumn = tokenColumn(headerLines, kind.tagLine, kind.name);
        const typedefColumn = tokenColumn(headerLines, kind.typedefLine, kind.name, 1);
        for (const [file, lines, tagUseLine, aliasUseLine] of [
          [header, headerLines, kind.headerTagUseLine, kind.headerAliasUseLine],
          [consumer, consumerLines, kind.consumerTagLine, kind.consumerAliasLine],
        ] as const) {
          await expectDefinitionAt(file, lines, tagUseLine, kind.name, 0, header, kind.tagLine, tagColumn);
          await expectDefinitionAt(file, lines, aliasUseLine, kind.name, 0, header, kind.typedefLine, typedefColumn);
        }
        // The tag token inside `typedef struct Item Item;` is a tag reference, not the typedef
        // declared on the same line.
        await expectDefinitionAt(header, headerLines, kind.typedefLine, kind.name, 0, header, kind.tagLine, tagColumn);
      }

      // The enum tag and typedef share SymbolKind.TypeAlias, so both declarations must resolve to
      // themselves instead of each other.
      const color = names[2]!;
      await expectDefinitionAt(
        header,
        headerLines,
        color.tagLine,
        color.name,
        0,
        header,
        color.tagLine,
        tokenColumn(headerLines, color.tagLine, color.name),
      );
      await expectDefinitionAt(
        header,
        headerLines,
        color.typedefLine,
        color.name,
        1,
        header,
        color.typedefLine,
        tokenColumn(headerLines, color.typedefLine, color.name, 1),
      );

      // A nested local ordinary-name shadow hides the typedef inside the function but never the
      // tag: `struct Item` still reaches the header tag while bare `Item` reaches the local.
      const item = names[0]!;
      await expectDefinitionAt(
        consumer,
        consumerLines,
        item.shadowTagLine!,
        item.name,
        0,
        header,
        item.tagLine,
        tokenColumn(headerLines, item.tagLine, item.name),
      );
      await expectDefinitionAt(
        consumer,
        consumerLines,
        item.shadowTagLine! + 1,
        item.name,
        0,
        consumer,
        9,
        tokenColumn(consumerLines, 9, item.name),
      );

      const referenceSites = async (file: string, line: number, column: number) => {
        const result = await findReferences(index, { file, line, column });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Expected references");
        return result.references.map((reference) => ({
          file: normalizePath(reference.file),
          line: reference.range.start.line,
          column: reference.range.start.column,
        }));
      };
      const hasSite = (
        sites: ReadonlyArray<{ file: string; line: number; column: number }>,
        file: string,
        line: number,
        column: number,
      ): boolean =>
        sites.some((site) => site.file === normalizePath(file) && site.line === line && site.column === column);
      const consumerKey = normalizePath(consumer);

      for (const kind of names) {
        const tagDeclColumn = tokenColumn(headerLines, kind.tagLine, kind.name);
        const typedefColumn = tokenColumn(headerLines, kind.typedefLine, kind.name, 1);
        const typedefTagColumn = tokenColumn(headerLines, kind.typedefLine, kind.name);
        const headerTagUseColumn = tokenColumn(headerLines, kind.headerTagUseLine, kind.name);
        const headerAliasUseColumn = tokenColumn(headerLines, kind.headerAliasUseLine, kind.name);
        const tagReferences = await referenceSites(header, kind.tagLine, tagDeclColumn);
        const aliasReferences = await referenceSites(header, kind.typedefLine, typedefColumn);

        // Exact consumer sets: tag-form uses belong to the tag (including the use inside the
        // shadowed function) and bare uses to the typedef, with no cross-namespace rows.
        expect(tagReferences.filter((site) => site.file === consumerKey)).toEqual([
          {
            file: consumerKey,
            line: kind.consumerTagLine,
            column: tokenColumn(consumerLines, kind.consumerTagLine, kind.name),
          },
          ...(kind.shadowTagLine === undefined
            ? []
            : [
                {
                  file: consumerKey,
                  line: kind.shadowTagLine,
                  column: tokenColumn(consumerLines, kind.shadowTagLine, kind.name),
                },
              ]),
        ]);
        expect(aliasReferences.filter((site) => site.file === consumerKey)).toEqual([
          {
            file: consumerKey,
            line: kind.consumerAliasLine,
            column: tokenColumn(consumerLines, kind.consumerAliasLine, kind.name),
          },
        ]);

        // Same-file rows follow the same split: the tag owns its declaration, the file-scope tag
        // use, and the tag token inside the typedef statement; the typedef owns only its own token
        // and the bare alias use.
        expect(hasSite(tagReferences, header, kind.tagLine, tagDeclColumn)).toBe(true);
        expect(hasSite(tagReferences, header, kind.headerTagUseLine, headerTagUseColumn)).toBe(true);
        expect(hasSite(tagReferences, header, kind.typedefLine, typedefTagColumn)).toBe(true);
        expect(hasSite(tagReferences, header, kind.typedefLine, typedefColumn)).toBe(false);
        expect(hasSite(tagReferences, header, kind.headerAliasUseLine, headerAliasUseColumn)).toBe(false);
        expect(hasSite(aliasReferences, header, kind.typedefLine, typedefColumn)).toBe(true);
        expect(hasSite(aliasReferences, header, kind.headerAliasUseLine, headerAliasUseColumn)).toBe(true);
        expect(hasSite(aliasReferences, header, kind.tagLine, tagDeclColumn)).toBe(false);
        expect(hasSite(aliasReferences, header, kind.headerTagUseLine, headerTagUseColumn)).toBe(false);
        expect(hasSite(aliasReferences, header, kind.typedefLine, typedefTagColumn)).toBe(false);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves forward-tag scope and namespace-specific graph aliases through disk reloads", async () => {
    useTypeScriptEngine("a C or C++ function that several files declare");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-forward-graph-"));
    try {
      const header = normalizePath(path.join(root, "api.h"));
      const file = normalizePath(path.join(root, "main.c"));
      await writeFile(
        header,
        [
          "struct Item { int value; };",
          "typedef struct Item Item;",
          "enum Color { RED };",
          "typedef enum Color Color;",
          "struct run { int value; };",
          "int run(void);",
          "struct Forward;",
        ].join("\n"),
      );
      const lines = [
        '#include "api.h"',
        "struct Item;",
        "struct Item *outer;",
        "Item ordinary;",
        "void nested(void) {",
        "  struct Item;",
        "  struct Item *inner;",
        "}",
        "struct Forward; struct Forward { int value; };",
        "struct Forward *completed;",
        "int caller(void) { return run(); }",
      ];
      await writeFile(file, lines.join("\n"));
      for (const cache of ["off", "disk", "disk"] as const) {
        const index = await buildProjectIndexIncremental(root, { cache });
        for (const [line, name, target, targetLine] of [
          [2, "Item", header, 1],
          [3, "Item", header, 1],
          [4, "Item", header, 2],
          [6, "Item", file, 6],
          [7, "Item", file, 6],
          [10, "Forward", file, 9],
        ] as const) {
          const result = await goToDefinition(index, { file, line, column: lines[line - 1]!.indexOf(name) + 1 });
          expect(result).toMatchObject({
            status: "ok",
            definition: { file: target, range: { start: { line: targetLine } } },
          });
        }
        const refs = await findReferences(index, { file: header, line: 1, column: 8 });
        expect(refs.status).toBe("ok");
        expect(resolveExport(index, file, "Forward", { cNamespace: "tag", allowLocalFallback: false })).toMatchObject({
          kind: "resolved",
          def: {
            file,
            range: { start: { line: 9, column: lines[8]!.lastIndexOf("Forward") + 1 } },
          },
        });
        for (const [line, column] of [
          [9, lines[8]!.indexOf("Forward") + 1],
          [9, lines[8]!.lastIndexOf("Forward") + 1],
          [10, lines[9]!.indexOf("Forward") + 1],
        ] as const) {
          const completedReferences = await findReferences(index, { file, line, column });
          expect(completedReferences.status).toBe("ok");
          if (completedReferences.status !== "ok") throw new Error("Expected completed tag references");
          expect(
            completedReferences.references
              .filter((ref) => normalizePath(ref.file) === file)
              .map((ref) => [ref.range.start.line, ref.range.start.column]),
          ).toEqual([
            [9, lines[8]!.indexOf("Forward") + 1],
            [9, lines[8]!.lastIndexOf("Forward") + 1],
            [10, lines[9]!.indexOf("Forward") + 1],
          ]);
        }
        const headerDefinitions = index.byFile
          .get(fileIdentityKey(header))!
          .exports.flatMap((entry) => (entry.type === "local" ? [entry.target] : []));
        if (refs.status !== "ok") throw new Error("Expected header tag references");
        expect(
          refs.references.filter((ref) => normalizePath(ref.file) === file).map((ref) => ref.range.start.line),
        ).toEqual([2, 3]);
        for (const buildGraph of [buildSymbolGraph, buildSymbolGraphDetailed]) {
          const graph = await buildGraph(index);
          for (const name of ["Item", "Color", "run"]) {
            const aliasEdges = graph.edges.filter((edge) => {
              const from = graph.nodes.get(edge.from);
              return from?.file === file && from.kind === "import" && from.name === name;
            });
            expect(aliasEdges.map((edge) => edge.to).sort()).toEqual(
              headerDefinitions
                .filter((def) => def.localName === name)
                .map(defNodeId)
                .sort(),
            );
            expect(new Set(aliasEdges.map((edge) => edge.from)).size).toBe(2);
            const importedSymbols = listSymbols(index, { file, includeImports: true }).filter(
              (symbol) => symbol.kind === "import" && symbol.name === name,
            );
            expect(importedSymbols.map((symbol) => symbol.id).sort()).toEqual(
              aliasEdges.map((edge) => edge.from).sort(),
            );
            for (const edge of aliasEdges) {
              const target = goToDefinitionById(index, edge.from);
              expect(target.status).toBe("ok");
              if (target.status !== "ok") throw new Error("Expected a role-specific import handle");
              expect(defNodeId(target.definition)).toBe(edge.to);
            }
          }
          if (buildGraph === buildSymbolGraphDetailed) {
            expect(
              graph.edges
                .filter((edge) => edge.label === "calls")
                .map((edge) => [graph.nodes.get(edge.from)?.name, graph.nodes.get(edge.to)?.name]),
            ).toEqual([["caller", "run"]]);
          }
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps C array-bound users and omits the definition-to-prototype use", async () => {
    useTypeScriptEngine("a C or C++ function that several files declare");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-array-bounds-"));
    const header = normalizePath(path.join(root, "api.h"));
    const uses = normalizePath(path.join(root, "uses.c"));
    const caller = normalizePath(path.join(root, "caller.c"));
    const decoy = normalizePath(path.join(root, "decoy.c"));
    const headerSource = ["enum { count = 5 };", "int linked(int a);", "int callee(int a);", ""].join("\n");
    const usesLines = [
      '#include "api.h"',
      "int linked(int a) { return callee(a); }",
      "int bound(void) { int buffer[count]; return sizeof buffer; }",
      "int parameter_bound(int (*p)[count]) { return sizeof *p; }",
      "int local_shadow(void) { int count = 2; return count; }",
      "int second_decl(void) { int *unused, count; return 0; }",
      "int second_bound(void) { int *unused, arr[/* size */ count]; return sizeof arr; }",
      "int abstract_bound(void) { return sizeof(int (*)(int [count])); }",
    ];
    const decoySource = ["enum { count = 8 };", "static int linked(int a) { return 0; }", ""].join("\n");
    try {
      await writeFile(header, headerSource, "utf8");
      await writeFile(uses, usesLines.join("\n") + "\n", "utf8");
      await writeFile(caller, '#include "api.h"\nint external_user(void) { return linked(2); }\n', "utf8");
      await writeFile(decoy, decoySource, "utf8");

      for (const cache of ["off", "disk", "disk"] as const) {
        const index = await buildProjectIndexIncremental(root, { cache });
        const graph = await buildSymbolGraphDetailed(index);
        const headerCount = index.byFile
          .get(fileIdentityKey(header))!
          .locals.find((local) => local.localName === "count")!;
        const headerLinked = index.byFile
          .get(fileIdentityKey(header))!
          .locals.find((local) => local.localName === "linked")!;
        const decoyCount = index.byFile
          .get(fileIdentityKey(decoy))!
          .locals.find((local) => local.localName === "count")!;

        const usesEdgesTo = (targetId: string) =>
          graph.edges
            .filter((edge) => edge.label === "uses" && edge.to === targetId)
            .map((edge) => graph.nodes.get(edge.from)?.name)
            .sort();
        expect(usesEdgesTo(defNodeId(headerCount))).toEqual(
          expect.arrayContaining(["bound", "parameter_bound", "second_bound", "abstract_bound", "second_decl"]),
        );
        expect(usesEdgesTo(defNodeId(decoyCount))).toEqual([]);
        expect(usesEdgesTo(defNodeId(headerLinked))).toEqual(["external_user"]);

        const linkedImpact = await collectImpactContext(index, [header], [defNodeId(headerLinked)], 1);
        expect(
          linkedImpact.symbolNeighbors
            .map(({ file, name, kind, relationship }) => [file, name, kind, relationship])
            .sort(),
        ).toEqual(
          [
            [caller, "external_user", "function", "usedBy"],
            [caller, "linked", "import", "usedBy"],
            [uses, "linked", "import", "usedBy"],
          ].sort(),
        );

        const impact = await collectImpactContext(index, [header], [defNodeId(headerCount)], 1);
        expect(impact.symbolNeighbors.map((node) => node.name)).toEqual(
          expect.arrayContaining(["bound", "parameter_bound", "second_bound", "abstract_bound", "second_decl"]),
        );
        const decoyImpact = await collectImpactContext(index, [decoy], [defNodeId(decoyCount)], 1);
        expect(decoyImpact.symbolNeighbors.map((node) => node.name)).not.toContain("bound");
        expect(decoyImpact.symbolNeighbors.map((node) => node.name)).not.toContain("parameter_bound");

        const localShadowUseCol = usesLines[4]!.lastIndexOf("count") + 1;
        const localResolved = await goToDefinition(index, { file: uses, line: 5, column: localShadowUseCol });
        expect(localResolved.status).toBe("ok");
        if (localResolved.status === "ok") {
          expect(normalizePath(localResolved.definition.file)).toBe(uses);
          expect(localResolved.definition.range.start.line).toBe(5);
        }

        const refs = await findReferences(index, {
          file: header,
          line: headerCount.range.start.line,
          column: headerCount.range.start.column,
        });
        expect(refs.status).toBe("ok");
        if (refs.status === "ok") {
          const sites = refs.references.map((ref) => `${normalizePath(ref.file)}:${ref.range.start.line}`);
          expect(sites).toContain(`${header}:1`);
          expect(sites).not.toContain(`${uses}:5`);
          expect(sites).not.toContain(`${decoy}:1`);
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    { header: "api.h", source: "forms.c", decoy: "decoy.c" },
    { header: "api.hpp", source: "forms.cpp", decoy: "decoy.cpp" },
  ])("separates declaration names from operands and macro aliases in $source", async ({ header, source, decoy }) => {
    useTypeScriptEngine("what a C or C++ function uses");
    const declarations =
      "int a(void), b(void), A(void), cb(void), p(void), k(void), Local(void);\n" +
      "enum { W = 1, Z = 2, V = 0, Width = 2 };\n";
    const macros = "#define DIRECT 1\n#define APPLY(x) (x)\n#define FORMAL 1\n";
    const fixture = await buildConsumerAgreementFixture("cg-c-family-names-", {
      [header]: `${declarations}${macros}typedef int Fn;\nint target(int);\n`,
      [decoy]: `${declarations}${macros}typedef int Fn;\nstatic int target(int x) { return x; }\n`,
      [source]: [
        `#include "${header}"`,
        "int named_bits(void) { struct Local { unsigned a:W, b:Z; }; return 0; }",
        "int recovered_width(void) { struct Local { unsigned : /* note */ Width; }; return 0; }",
        "int enumerator(void) { enum Local { A = V }; return 0; }",
        "int callback(void) { int (*cb)(int p) = target; typedef int (*Fn)(int k); return 0; }",
        "int forward(void) { struct Local; return 0; }",
        "int ordinary(void) { return Local(); }",
        "int macro_use(void) { return DIRECT; }",
        "int macros(void) {",
        "#undef DIRECT",
        "#define DIRECT 2",
        "#undef APPLY",
        "#define APPLY(FORMAL) ((FORMAL) + 2)",
        "  return 0;",
        "}",
        "",
      ].join("\n"),
    });
    try {
      const { graph, paths } = fixture;
      const uses = graph.edges.flatMap((edge) => {
        if (edge.label !== "uses") return [];
        const from = graph.nodes.get(edge.from);
        const to = graph.nodes.get(edge.to);
        if (from?.file !== paths[source] || to?.file !== paths[header]) return [];
        return [`${from.name} -> ${to.name}`];
      });
      expect(uses.sort()).toEqual([
        "callback -> target",
        "enumerator -> V",
        "macro_use -> DIRECT",
        "macros -> APPLY",
        "macros -> DIRECT",
        "macros -> FORMAL",
        "named_bits -> W",
        "named_bits -> Z",
        "ordinary -> Local",
        "recovered_width -> Width",
      ]);
      expect(graph.edges.some((edge) => edge.label === "uses" && graph.nodes.get(edge.to)?.file === paths[decoy])).toBe(
        false,
      );
    } finally {
      await disposeConsumerAgreementFixture(fixture);
    }
  });

  it("does not use header functions at C K&R parameter names", async () => {
    useTypeScriptEngine("what a C or C++ function uses");
    const fixture = await buildConsumerAgreementFixture("cg-c-kr-names-", {
      "api.h": "int a(void);\nint b(void);\n",
      "use.c": '#include "api.h"\nint old(a, b) int a; long b; { return 0; }\nint read(void) { return a() + b(); }\n',
    });
    try {
      const { graph } = fixture;
      expect(
        graph.edges
          .filter((edge) => edge.label === "uses")
          .map((edge) => [graph.nodes.get(edge.from)?.name, graph.nodes.get(edge.to)?.name])
          .sort(),
      ).toEqual([
        ["read", "a"],
        ["read", "b"],
      ]);
    } finally {
      await disposeConsumerAgreementFixture(fixture);
    }
  });

  it("keeps C function declaration macros distinct from the declared function name", async () => {
    useTypeScriptEngine("what a C or C++ function uses");
    const fixture = await buildConsumerAgreementFixture("cg-c-declaration-macro-", {
      "api.h": "#define CJSON_PUBLIC(type) type\n#define DECLARE(name) name\nCJSON_PUBLIC(int) wrapped(void);\n",
      "use.c": [
        '#include "api.h"',
        "CJSON_PUBLIC(int) wrapped(void) { return 0; }",
        "int macro_prototype(void) { int DECLARE(expanded)(int arg); return 0; }",
        "",
      ].join("\n"),
    });
    try {
      const { graph } = fixture;
      const uses = graph.edges
        .filter((edge) => edge.label === "uses")
        .map((edge) => [graph.nodes.get(edge.from)?.name, graph.nodes.get(edge.to)?.name])
        .sort();
      expect(uses).toEqual([
        ["macro_prototype", "DECLARE"],
        ["wrapped", "CJSON_PUBLIC"],
      ]);
    } finally {
      await disposeConsumerAgreementFixture(fixture);
    }
  });

  it.each([
    { header: "api.h", source: "forms.c" },
    { header: "api.hpp", source: "forms.cpp" },
  ])("keeps real macro uses at declarator-shaped names in $source", async ({ header, source }) => {
    useTypeScriptEngine("what a C or C++ function uses");
    const fixture = await buildConsumerAgreementFixture("cg-c-family-macro-use-", {
      [header]: [
        "#define DECLARE(name) name",
        "#define LOCAL local",
        "#define FUNCTION(args) expanded(args)",
        "extern int imported_value;",
        "int ordinary(int value);",
        "",
      ].join("\n"),
      [source]: [
        `#include "${header}"`,
        "int uses_macro(void) { int DECLARE(local); return 0; }",
        "int object_like(void) { int LOCAL = 0; return 0; }",
        "int FUNCTION(int value) { return value; }",
        "int ordinary(int value) { return value; }",
        "int real_call(void) { return ordinary(1); }",
        "int shadows_variable(void) { int imported_value = 1; return 0; }",
        "",
      ].join("\n"),
    });
    try {
      const { graph, paths } = fixture;
      const uses = graph.edges.flatMap((edge) => {
        if (edge.label !== "uses") return [];
        const from = graph.nodes.get(edge.from);
        const to = graph.nodes.get(edge.to);
        if (from?.file !== paths[source] || to?.file !== paths[header]) return [];
        return [`${from.name} -> ${to.name}`];
      });
      expect(uses.sort()).toEqual([
        "FUNCTION -> FUNCTION",
        "object_like -> LOCAL",
        "real_call -> ordinary",
        "shadows_variable -> imported_value",
        "uses_macro -> DECLARE",
      ]);
    } finally {
      await disposeConsumerAgreementFixture(fixture);
    }
  });
});

describe("C field reference boundaries", () => {
  it.each(WARM_BUILDS)("keeps opaque field uses unsafe without dropping proven reads ($name)", async (warm) => {
    useTypeScriptEngine("the place of a doubt");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-designators-"));
    const header = "repo.h";
    const consumer = "main.c";
    const unused = '#include "repo.h"\nint read_count(void) { return 0; }\n';
    const used = '#include "repo.h"\nint read_count(struct Repo *r) { return r->count; }\n';
    const designated = '#include "wrap.h"\nAlias make(void) { return (Alias){ . /* label */ count = 1 }; }\n';
    const macro = '#include "repo.h"\n#include "macros.h"\nint read_count(struct Repo *r) { return COUNT(r); }\n';
    const returnCount = (value: string) =>
      `int read_count(struct Repo *r) {\n  int count = 1;\n  return ${value} + r->count + count;\n}\n`;
    const offset = '#include <stddef.h>\n#include "wrap.h"\n';
    const fieldArgument = "  return GET(r, count) + r->count;\n}\n";
    const macroArgument = '#include "repo.h"\n#include "macros.h"\nint read_count(struct Repo *r) {\n' + fieldArgument;
    const localMacro =
      '#include "repo.h"\nint read_count(struct Repo *r) {\n#define GET(r, f) ((r)->f)\n' + fieldArgument;
    const ordinary = '#include "repo.h"\nint take(int);\n';
    const query = { uses: [], declarations: [{ file: header, line: 1, token: "count" }], rename: true };
    try {
      await writeFiles(root, {
        [header]: "struct Repo { int count; };\n",
        "wrap.h": '#include "repo.h"\ntypedef struct Repo Alias;\n',
        "macros.h": "#define COUNT(r) ((r)->count)\n#define GET(r, f) ((r)->f)\n",
        [consumer]: unused,
        "unrelated.c":
          "struct Other { int count; };\nint read_other(void) { return ((struct Other){ .count = 2 }).count; }\n",
      });
      const check = async (
        source: string,
        coverage: "partial" | { doubt: string },
        sites = ["repo.h:1:19"],
        line = 0,
        targets: string[] = [],
      ) => {
        await writeFiles(root, { [consumer]: source });
        const { index, cold } = await warmMatchingCold(warm, root);
        const at = {
          ...query,
          uses: targets.map((_, occurrence) => ({ file: consumer, line, token: "count", occurrence: occurrence + 1 })),
          detail: true,
        };
        const answer = await probeAnswers(root, await snapshotOf(root, index), at);
        expect(answer).toEqual(await probeAnswers(root, await snapshotOf(root, cold), at));
        expect(answer.gotos).toEqual(targets);
        // Existing field guards keep their own reason. Otherwise the first unplaced spelling is explicit.
        const doubt = typeof coverage === "object" ? coverage.doubt : undefined;
        expect(answer.references).toEqual([
          { coverage: "partial", sites, ...(doubt && { unaccountedOccurrence: doubt }) },
        ]);
        expect(answer.renames).toMatchObject([
          { safe: false, sites, ...(doubt && { warnings: [`unaccounted_occurrence:${doubt}`] }) },
        ]);
        expect(answer.uses?.filter((edge) => edge.includes(" -> repo.h:count @"))).toEqual(
          sites
            .filter((site) => site.startsWith("main.c:"))
            .map((site) => `main.c:read_count -> repo.h:count @${site}`),
        );
      };
      const otherField = { doubt: "unrelated.c:2:49" };
      await check(unused, otherField);
      await check(used, otherField, ["main.c:2:44", "repo.h:1:19"]);
      await check(designated, "partial");
      await check(macro, "partial");
      for (const source of [macroArgument, localMacro]) {
        await check(source, "partial", ["main.c:4:29", "repo.h:1:19"], 4, ["not_found", "repo.h:1:19"]);
      }
      await check(macroArgument.replace(" + r->count", ""), "partial", ["repo.h:1:19"], 4, ["not_found"]);
      await check(
        offset + returnCount("offsetof(struct Repo, count) + offsetof(Alias, count)"),
        otherField,
        ["main.c:5:32", "main.c:5:57", "main.c:5:69", "repo.h:1:19"],
        5,
        ["repo.h:1:19", "repo.h:1:19", "repo.h:1:19", "main.c:4:7"],
      );
      await check(offset + returnCount("offsetof(Missing, count)"), "partial", ["main.c:5:40", "repo.h:1:19"], 5, [
        "not_found",
        "repo.h:1:19",
        "main.c:4:7",
      ]);
      await check(ordinary + returnCount("take(count)"), otherField, ["main.c:5:27", "repo.h:1:19"], 5, [
        "main.c:4:7",
        "repo.h:1:19",
        "main.c:4:7",
      ]);
      await check(
        ordinary + "int read_count(struct Repo *r) {\n  return take(count) + r->count;\n}\n",
        { doubt: "main.c:4:15" },
        ["main.c:4:27", "repo.h:1:19"],
        4,
        ["not_found", "repo.h:1:19"],
      );
      closeDiskCacheDatabase(root);
      await check(designated, "partial");
      await check(unused, otherField);
    } finally {
      closeDiskCacheDatabase(root);
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(WARM_BUILDS)("updates header field and typedef answers after edits ($name)", async (warm) => {
    useTypeScriptEngine("a member of a known C or C++ value");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-header-fields-"));
    const alias = "typedef struct Repo Alias;\n";
    const source =
      '#include "wrap.h"\nint read_count(Alias *r) {\n  Alias local = { .count = 1 };\n  return r->count + local.count;\n}\n';
    const uses = [
      { file: "main.c", line: 3, token: "count" },
      { file: "main.c", line: 4, token: "count" },
      { file: "main.c", line: 4, token: "count", occurrence: 2 },
    ];
    const useSites = ["main.c:3:20", "main.c:4:13", "main.c:4:27"];
    const wrap = '#include "repo.h"\n#include "decoy.h"\n';
    const repo = "struct Repo { int count; };\n";
    const decoy = "struct Decoy { int count; };\n";
    try {
      await writeFiles(root, {
        "main.c": source,
        "wrap.h": wrap + alias,
        "repo.h": "struct Repo { int untouched; };\n",
        "decoy.h": decoy,
      });
      const check = async (target: "repo.h" | "decoy.h" | undefined, includesRepoField: boolean) => {
        const declarations = [{ file: "decoy.h", line: 1, token: "count" }];
        if (includesRepoField) declarations.push({ file: "repo.h", line: 1, token: "count" });
        const probe = { uses, declarations, rename: true, detail: true };
        const { index, cold } = await warmMatchingCold(warm, root);
        const answer = await probeAnswers(root, await snapshotOf(root, index), probe);
        expect(answer).toEqual(await probeAnswers(root, await snapshotOf(root, cold), probe));
        if (warm.name.startsWith("disk")) {
          closeDiskCacheDatabase(root);
          clearMemoryCache();
          const reopened = await warm.build(root, { timings: {} });
          expect(await probeAnswers(root, await snapshotOf(root, reopened), probe)).toEqual(answer);
        }
        const fieldSite = (file: string) => `${file}:1:${file === "repo.h" ? 19 : 20}`;
        expect(answer.gotos).toEqual(uses.map(() => (target ? fieldSite(target) : "not_found")));
        expect(answer.uses?.filter((edge) => edge.includes(":count @"))).toEqual(
          target ? useSites.map((site) => `main.c:read_count -> ${target}:count @${site}`) : [],
        );
        for (let i = 0; i < declarations.length; i++) {
          const { file } = declarations[i]!;
          const sites = file === target ? [fieldSite(file), ...useSites].sort() : [fieldSite(file)];
          expect(answer.references[i]).toMatchObject({ sites });
          if (target) {
            expect(answer.references[i]).toEqual({ coverage: "complete", sites });
            expect(answer.renames[i]).toEqual({ safe: true, sites, warnings: [] });
          }
        }
      };
      await check(undefined, false);
      await writeFiles(root, { "repo.h": repo });
      await check("repo.h", true);
      await writeFiles(root, {
        "repo.h": `#ifdef ALTERNATE\n${repo}#else\n${repo.replace("count", "quantity")}#endif\n`,
      });
      await check(undefined, false);
      await writeFiles(root, { "repo.h": "struct Repo { int untouched; };\n" });
      await check(undefined, false);
      await writeFiles(root, { "repo.h": repo.replace("count", "quantity") });
      await check(undefined, false);
      await writeFiles(root, { "repo.h": repo, "main.c": source.replace('#include "wrap.h"', "") });
      await check(undefined, true);
      await writeFiles(root, {
        "main.c": source,
        "wrap.h": wrap,
        "decoy.h": decoy + "typedef struct Decoy Alias;\n",
      });
      await check("decoy.h", true);
      await writeFiles(root, { "wrap.h": wrap + alias, "decoy.h": decoy });
      await check("repo.h", true);
    } finally {
      closeDiskCacheDatabase(root);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("follows the declarators of nested C receivers without turning field reads into free calls", async () => {
    useTypeScriptEngine("a member of a known C or C++ value");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-written-fields-"));
    const header = "schema.h";
    const file = "use.c";
    try {
      await writeFiles(root, {
        [header]: [
          "struct Cell;",
          "typedef struct Cell CellAlias;",
          "typedef struct {",
          "    union { int anonymousValue; long ignored; };",
          "    CellAlias *child;",
          "    int (*run)(int);",
          "} Parent;",
          '#include "decoy.h"',
          "struct Cell { int value; struct Cell *next; };",
          "int run(int);",
          "struct Bits { unsigned value : 3; };",
          "struct Outer { struct Inner { int value; } in; int value; };",
          "",
        ].join("\n"),
        "decoy.h": "struct Decoy { int value; int anonymousValue; };\n",
        "alt.h": "struct Config { int setting; };\n",
        "default.h": "struct Config { long setting; };\n",
        [file]: [
          '#include "schema.h"',
          "static Parent global;",
          "int chain(Parent *p) { return p->child->value; }",
          "int dot(CellAlias *p) { return (*p).value + p[0].value; }",
          "int anonymous(void) { return (&global)->anonymousValue; }",
          "int invoke(Parent *p) { return p->run(1) + run(2); }",
          "int initialize(void) { Parent local = { .anonymousValue = 1 }; return local.anonymousValue; }",
          "Parent *factory(void);",
          "int opaque(void) { return factory()->anonymousValue; }",
          "int cast(void *p) { return ((struct Cell *)p)->value; }",
          "static struct Decoy tracked;",
          "int shadow(void) { struct Cell tracked; return tracked.value; }",
          "int global_read(void) { return tracked.value; }",
          "int list(const struct Cell *p, volatile struct Cell *q) { return p->next->next->value + q->value; }",
          "int array(void) { struct Cell cells[2]; return cells[1].value; }",
          "int bits(struct Bits *p) { return p->value; }",
          "int nested(struct Outer *p) { return p->in.value + p->value; }",
          "int knr(p) struct Cell *p; { return p->value; }",
          "#ifdef ALTERNATE",
          '#include "alt.h"',
          "#else",
          '#include "default.h"',
          "#endif",
          "int config(struct Config *p) { return p->setting; }",
          "",
        ].join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off", threads: 1 });
      const answer = await probeAnswers(root, await snapshotOf(root, index), {
        uses: [
          { file, line: 3, token: "child" },
          { file, line: 3, token: "value" },
          { file, line: 4, token: "value" },
          { file, line: 4, token: "value", occurrence: 2 },
          { file, line: 5, token: "anonymousValue" },
          { file, line: 6, token: "run" },
          { file, line: 6, token: "run", occurrence: 2 },
          { file, line: 7, token: "anonymousValue" },
          { file, line: 9, token: "anonymousValue" },
          { file, line: 10, token: "value" },
          { file, line: 12, token: "value" },
          { file, line: 13, token: "value" },
          { file, line: 14, token: "next" },
          { file, line: 14, token: "next", occurrence: 2 },
          { file, line: 14, token: "value" },
          { file, line: 14, token: "value", occurrence: 2 },
          { file, line: 15, token: "value" },
          { file, line: 16, token: "value" },
          { file, line: 17, token: "value" },
          { file, line: 17, token: "value", occurrence: 2 },
          { file, line: 18, token: "value" },
          { file, line: 24, token: "setting" },
        ],
        declarations: [
          { file: header, line: 4, token: "anonymousValue" },
          { file: header, line: 6, token: "run" },
          { file: "decoy.h", line: 1, token: "value" },
          { file: header, line: 9, token: "value" },
          { file: header, line: 9, token: "next" },
          { file: header, line: 11, token: "value" },
          { file: header, line: 12, token: "value" },
          { file: header, line: 12, token: "value", occurrence: 2 },
          { file: "alt.h", line: 1, token: "setting" },
          { file: "default.h", line: 1, token: "setting" },
        ],
        rename: true,
        detail: true,
      });
      expect(answer.gotos).toEqual([
        "schema.h:5:16",
        "schema.h:9:19",
        "schema.h:9:19",
        "schema.h:9:19",
        "schema.h:4:17",
        "schema.h:6:11",
        "schema.h:10:5",
        "schema.h:4:17",
        "not_found",
        "schema.h:9:19",
        "schema.h:9:19",
        "decoy.h:1:20",
        "schema.h:9:39",
        "schema.h:9:39",
        "schema.h:9:19",
        "schema.h:9:19",
        "schema.h:9:19",
        "schema.h:11:24",
        "schema.h:12:35",
        "schema.h:12:52",
        "schema.h:9:19",
        "not_found",
      ]);
      expect(answer.references).toEqual([
        { coverage: "partial", sites: ["schema.h:4:17", "use.c:5:41", "use.c:7:42", "use.c:7:77"] },
        { coverage: "complete", sites: ["schema.h:6:11", "use.c:6:35"] },
        { coverage: "complete", sites: ["decoy.h:1:20", "use.c:13:40"] },
        {
          coverage: "complete",
          sites: [
            "schema.h:9:19",
            "use.c:10:48",
            "use.c:12:56",
            "use.c:14:81",
            "use.c:14:92",
            "use.c:15:57",
            "use.c:18:40",
            "use.c:3:41",
            "use.c:4:37",
            "use.c:4:50",
          ],
        },
        { coverage: "complete", sites: ["schema.h:9:39", "use.c:14:69", "use.c:14:75"] },
        { coverage: "complete", sites: ["schema.h:11:24", "use.c:16:38"] },
        { coverage: "complete", sites: ["schema.h:12:35", "use.c:17:44"] },
        { coverage: "complete", sites: ["schema.h:12:52", "use.c:17:55"] },
        { coverage: "partial", sites: ["alt.h:1:21"] },
        { coverage: "partial", sites: ["default.h:1:22"] },
      ]);
      expect(answer.renames[0]).toMatchObject({ safe: false });
      expect(answer.calls).toEqual([
        "use.c:invoke -> schema.h:run @use.c:6:44",
        "use.c:opaque -> use.c:factory @use.c:9:27",
      ]);
      expect(answer.uses?.filter((edge) => edge.includes(" @use.c:"))).toEqual([
        "use.c:anonymous -> schema.h:anonymousValue @use.c:5:41",
        "use.c:array -> schema.h:value @use.c:15:57",
        "use.c:bits -> schema.h:value @use.c:16:38",
        "use.c:cast -> schema.h:value @use.c:10:48",
        "use.c:chain -> schema.h:child @use.c:3:34",
        "use.c:chain -> schema.h:value @use.c:3:41",
        "use.c:dot -> schema.h:value @use.c:4:37",
        "use.c:dot -> schema.h:value @use.c:4:50",
        "use.c:global_read -> decoy.h:value @use.c:13:40",
        "use.c:initialize -> schema.h:anonymousValue @use.c:7:42",
        "use.c:initialize -> schema.h:anonymousValue @use.c:7:77",
        "use.c:invoke -> schema.h:run @use.c:6:35",
        "use.c:knr -> schema.h:value @use.c:18:40",
        "use.c:list -> schema.h:next @use.c:14:69",
        "use.c:list -> schema.h:next @use.c:14:75",
        "use.c:list -> schema.h:value @use.c:14:81",
        "use.c:list -> schema.h:value @use.c:14:92",
        "use.c:nested -> schema.h:in @use.c:17:41",
        "use.c:nested -> schema.h:value @use.c:17:44",
        "use.c:nested -> schema.h:value @use.c:17:55",
        "use.c:shadow -> schema.h:value @use.c:12:56",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not let a prototype parameter compete with a written receiver after syntax recovery", async () => {
    useTypeScriptEngine("the place of a doubt");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-c-recovered-receivers-"));
    const file = "use.c";
    try {
      await writeFiles(root, {
        [file]: [
          "struct Repo { int count; };",
          "struct Other { int count; };",
          "int prototype(struct Other *p);",
          "int read_count(void) {",
          "  struct Repo *p = 0;",
          "#if USE_BRANCH",
          "  if (p) {",
          "#else",
          "  if (!p) {",
          "#endif",
          "    return p->count;",
          "  }",
          "  return 0;",
          "}",
        ].join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off", threads: 1 });
      const answer = await probeAnswers(root, await snapshotOf(root, index), {
        uses: [{ file, line: 11, token: "count" }],
        declarations: [
          { file, line: 1, token: "count" },
          { file, line: 2, token: "count" },
        ],
        rename: true,
      });
      expect(answer.gotos).toEqual(["use.c:1:19"]);
      expect(answer.references).toEqual([
        { coverage: "partial", sites: ["use.c:11:15", "use.c:1:19"] },
        { coverage: "partial", sites: ["use.c:2:20"] },
      ]);
      expect(answer.renames).toMatchObject([{ safe: false }, { safe: false }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
