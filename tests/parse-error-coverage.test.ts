import { byEngine } from "./helpers/engine.js";
import { afterEach, describe, it, expect, vi } from "vitest";
import path from "node:path";
import os from "node:os";
import fsp from "node:fs/promises";
import {
  buildProjectIndex,
  buildProjectIndexFromFiles,
  buildProjectIndexIncremental,
  findReferences,
  type BuildReport,
} from "../src/index.js";
import {
  __resetNativeTreeSitterBindingForTests,
  __setNativeTreeSitterBindingForTests,
} from "../src/native/tree-sitter-native.js";
import { loadBinding } from "../src/native/runtime.js";
import { byStylesheetEngine, useTypeScriptEngine } from "./helpers/engine.js";
import { createStubNativeSyntaxTree } from "./helpers/native.js";
import * as filePrep from "../src/languages/file-prep.js";
import { previewRenameWithSession } from "../src/agent/rename-preview.js";
import { createAgentSession } from "../src/agent/session.js";
import { createTestIndexFromFiles } from "./test-utils.js";
import { workspaceSymbolsWithSession } from "../src/agent/workspace-symbols.js";
const languages = [
  {
    name: "TypeScript",
    extension: ".ts",
    definition: "export function name() { return 1; }\n",
    errorReference: 'import { name } from "./definition";\nconst broken = <name;\n',
    cleanReference: 'import { name } from "./definition";\nname();\n',
  },
  {
    name: "Python",
    extension: ".py",
    definition: "def name():\n    return 1\n",
    errorReference: "from definition import name\nclass :\n    name()\n",
    cleanReference: "from definition import name\nname()\n",
  },
  {
    name: "SQL",
    extension: ".sql",
    definition: "CREATE FUNCTION name() RETURNS integer AS $$ SELECT 1 $$ LANGUAGE sql;\n",
    errorReference: "EXEC name;\n",
    cleanReference: "SELECT name();\n",
  },
  {
    name: "SCSS",
    extension: ".scss",
    definition: "@mixin name { color: red; }\n",
    errorReference: '@import "./definition";\n.box { @include "name"; }\n.clean { @include name; }\n',
    cleanReference: '@import "./definition";\n.box { @include name; }\n',
  },
] as const;

type LanguageCase = (typeof languages)[number];
type ReferenceResult = Awaited<ReturnType<typeof findReferences>>;
type ParseErrorRange = { startIndex: number; endIndex: number };

async function findCoverage(
  language: LanguageCase,
  consumerSource: string,
  definitionSource: string = language.definition,
): Promise<{
  result: ReferenceResult;
  definitionFile: string;
  consumerFile: string;
  parseErrorRanges: ParseErrorRange[];
  definitionParseErrorRanges: ParseErrorRange[];
}> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-parse-error-coverage-"));
  const definitionFile = path.join(root, "definition" + language.extension).replace(/\\/g, "/");
  const consumerFile = path.join(root, "consumer" + language.extension).replace(/\\/g, "/");
  try {
    await fsp.writeFile(definitionFile, definitionSource, "utf8");
    await fsp.writeFile(consumerFile, consumerSource, "utf8");
    const index = await createTestIndexFromFiles(root, [definitionFile, consumerFile]);
    const result = await findReferences(index, {
      file: definitionFile,
      line: 1,
      column: definitionSource.indexOf("name") + 1,
    });
    const consumerModule = [...index.byFile.values()].find((module) => module.file === consumerFile);
    const definitionModule = [...index.byFile.values()].find((module) => module.file === definitionFile);
    return {
      result,
      definitionFile,
      consumerFile,
      parseErrorRanges: consumerModule?.parseErrorRanges ?? [],
      definitionParseErrorRanges: definitionModule?.parseErrorRanges ?? [],
    };
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

describe("parse-error reference coverage", () => {
  afterEach(() => {
    __resetNativeTreeSitterBindingForTests();
  });
  it("returns parse-error affected files in path order", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-coverage-order-"));
    const definition = path.join(root, "definition.ts").replace(/\\/g, "/");
    const a = path.join(root, "a.ts").replace(/\\/g, "/");
    const z = path.join(root, "z.ts").replace(/\\/g, "/");
    try {
      await fsp.writeFile(definition, "export function name() { return 1; }\n");
      const broken = 'import { name } from "./definition";\nconst broken = <name;\n';
      await fsp.writeFile(a, broken);
      await fsp.writeFile(z, broken);
      const index = await createTestIndexFromFiles(root, [definition, z, a]);
      const result = await findReferences(index, { file: definition, line: 1, column: 17 });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("reference lookup failed");
      expect(result.referenceCoverage?.affectedFiles).toEqual([a, z]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("returns member affected files in path order regardless of input order", async () => {
    // The broken text does not hold the wanted name.
    const isProven = true;
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-member-coverage-order-"));
    const definition = path.join(root, "definition.ts").replace(/\\/g, "/");
    const a = path.join(root, "a.ts").replace(/\\/g, "/");
    const z = path.join(root, "z.ts").replace(/\\/g, "/");
    try {
      const source = "export class Service { run() { return 1; } }\n";
      await fsp.writeFile(definition, source);
      const broken = 'import { Service } from "./definition";\nnew Service().run();\nconst broken = <unrelated;\n';
      await fsp.writeFile(a, broken);
      await fsp.writeFile(z, broken);
      for (const files of [
        [definition, z, a],
        [a, definition, z],
      ]) {
        const index = await createTestIndexFromFiles(root, files);
        const result = await findReferences(index, { file: definition, line: 1, column: source.indexOf("run") + 1 });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("member reference lookup failed");
        if (isProven) expect(result.referenceCoverage.state).toBe("complete");
        else expect(result.referenceCoverage).toMatchObject({ state: "partial", affectedFiles: [a, z] });
        expect(
          result.references.filter((reference) => reference.file !== definition).map((reference) => reference.file),
        ).toEqual([a, z]);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it.each(languages.filter((language) => language.name !== "SCSS"))(
    "marks an affected $name file partial when it has an ERROR/MISSING range",
    async (language) => {
      const { result, consumerFile, parseErrorRanges } = await findCoverage(language, language.errorReference);

      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(parseErrorRanges.length).toBeGreaterThan(0);
      const isNamed = ["TypeScript", "Python", ...byEngine("the place of a doubt", [], ["SQL"])].includes(
        language.name,
      );
      const place = { file: consumerFile, range: expect.anything() };
      expect(result.referenceCoverage).toEqual({
        scope: "indexed_candidates",
        state: "partial",
        reasons: ["parse_error"],
        affectedFiles: [consumerFile],
        ...(isNamed ? { unaccountedOccurrence: place } : {}),
      });
    },
  );

  it.each(languages)("keeps clean $name coverage unchanged", async (language) => {
    const { result, consumerFile, parseErrorRanges } = await findCoverage(language, language.cleanReference);

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(parseErrorRanges).toEqual([]);
    expect(result.references.some((reference) => reference.file === consumerFile)).toBe(true);
    expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
  });

  it("ignores an ERROR in a non-candidate file that does not mention or import the definition", async () => {
    const language = languages[0];
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-parse-error-noncandidate-"));
    const definitionFile = path.join(root, "definition.ts").replace(/\\/g, "/");
    const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
    const unrelatedFile = path.join(root, "unrelated.ts").replace(/\\/g, "/");
    const unrelatedSource = "const broken = <unrelated;\n";
    try {
      await fsp.writeFile(definitionFile, language.definition, "utf8");
      await fsp.writeFile(consumerFile, language.cleanReference, "utf8");
      await fsp.writeFile(unrelatedFile, unrelatedSource, "utf8");
      const index = await createTestIndexFromFiles(root, [definitionFile, consumerFile, unrelatedFile]);
      const unrelatedModule = [...index.byFile.values()].find((module) => module.file === unrelatedFile);
      expect(unrelatedModule?.parseErrorRanges?.length).toBeGreaterThan(0);

      const result = await findReferences(index, {
        file: definitionFile,
        line: 1,
        column: language.definition.indexOf("name") + 1,
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.references.some((reference) => reference.file === consumerFile)).toBe(true);
      expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a list complete when an ERROR in the declaring file does not hold the name", async () => {
    const language = languages[0];
    const definitionSource = `${language.definition}const broken = <unrelated;\n`;
    const { result, definitionParseErrorRanges } = await findCoverage(
      language,
      language.cleanReference,
      definitionSource,
    );

    expect(definitionParseErrorRanges.length).toBeGreaterThan(0);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    // The broken text does not hold the wanted name.
    expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
  });

  it("keeps a list complete when only a bracket is missing around a target reference", async () => {
    const language = languages[0];
    const { result, consumerFile, parseErrorRanges } = await findCoverage(
      language,
      'import { name } from "./definition";\nfunction f() { return name(1; }\n',
    );

    // Only a bracket is missing, so the text has every name.
    expect(parseErrorRanges.length).toBeGreaterThan(0);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.references.some((reference) => reference.file === consumerFile)).toBe(true);
    expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
  });

  it("keeps the proven SCSS use beside an invalid quoted mixin name", async () => {
    const language = languages[3];
    const { result, parseErrorRanges, consumerFile, definitionFile } = await findCoverage(
      language,
      language.errorReference,
    );

    expect(parseErrorRanges.length).toBeGreaterThan(0);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.referenceCoverage).toEqual(
      byStylesheetEngine(
        "a Sass parser error at a mixin name",
        { scope: "indexed_candidates", state: "complete" },
        {
          scope: "indexed_candidates",
          state: "partial",
          reasons: ["parse_error"],
          affectedFiles: [consumerFile],
          unaccountedOccurrence: {
            file: consumerFile,
            range: {
              start: { line: 2, column: 18, index: 41 },
              end: { line: 2, column: 22, index: 45 },
            },
          },
        },
      ),
    );
    expect(result.references.map(({ file, range }) => [file, range.start.line])).toEqual([
      [consumerFile, 3],
      [definitionFile, 1],
    ]);
  });

  it("marks SQL coverage parser-degraded when native parse-error projection is unavailable, including warm cache", async () => {
    useTypeScriptEngine("parser fault injection");
    const loaded = loadBinding();
    if (!loaded.loaded) throw new Error("Native addon required for SQL projection fallback test");
    const originalExtractLanguage = loaded.binding.extractLanguage;
    const legacyTree = createStubNativeSyntaxTree();
    Reflect.deleteProperty(legacyTree, "isMissing");
    __setNativeTreeSitterBindingForTests({
      ...loaded,
      binding: {
        ...loaded.binding,
        extractLanguage: (source, querySetId) => {
          const extraction = originalExtractLanguage(source, querySetId);
          return source.startsWith("SELECT normalize_email") ? { ...extraction, syntaxTree: legacyTree } : extraction;
        },
      },
    });

    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-parse-error-sql-legacy-"));
    const definitionFile = path.join(root, "schema.sql").replace(/\\/g, "/");
    const consumerFile = path.join(root, "query.sql").replace(/\\/g, "/");
    const definition = "CREATE FUNCTION normalize_email(e text) RETURNS text AS $$ SELECT e $$ LANGUAGE sql;\n";
    const consumer = "SELECT normalize_email(email) FROM users;\nSELECT ( FROM users;\n";
    const options = { cache: "disk" as const, threads: 1, useNativeWorkers: false };
    try {
      await fsp.writeFile(definitionFile, definition, "utf8");
      await fsp.writeFile(consumerFile, consumer, "utf8");
      await fsp.writeFile(path.join(root, "unrelated.sql"), "SELECT 1;\n", "utf8");
      for (const cacheState of ["cold", "incremental"] as const) {
        if (cacheState === "incremental") {
          await fsp.writeFile(path.join(root, "unrelated.sql"), "SELECT 2;\n", "utf8");
        }
        const report: BuildReport = { timings: {} };
        const index =
          cacheState === "cold"
            ? await buildProjectIndex(root, { ...options, report })
            : await buildProjectIndexIncremental(root, { ...options, report });
        const result = await findReferences(index, {
          file: definitionFile,
          line: 1,
          column: definition.indexOf("normalize_email") + 1,
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.referenceCoverage).toEqual({
          scope: "indexed_candidates",
          state: "partial",
          reasons: ["parser_degraded"],
          affectedFiles: [consumerFile],
        });
        if (cacheState === "incremental") {
          expect(report.manifest?.reused).toBe(true);
          expect(report.backend?.parser).toBeUndefined();
        }
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("preserves parse-error coverage through a warm per-file cache", async () => {
    const language = languages[0];
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-parse-error-cache-"));
    const definitionFile = path.join(root, "definition" + language.extension).replace(/\\/g, "/");
    const consumerFile = path.join(root, "consumer" + language.extension).replace(/\\/g, "/");
    const files = [definitionFile, consumerFile];
    const options = { cache: "disk" as const, cacheDir: path.join(root, "cache"), threads: 1 };
    try {
      await fsp.writeFile(definitionFile, language.definition, "utf8");
      await fsp.writeFile(consumerFile, language.errorReference, "utf8");
      await buildProjectIndexFromFiles(root, files, options);
      const report: BuildReport = { timings: {} };
      const index = await buildProjectIndexFromFiles(root, files, { ...options, report });
      expect(report.cache?.hits).toBeGreaterThan(0);
      const result = await findReferences(index, {
        file: definitionFile,
        line: 1,
        column: language.definition.indexOf("name") + 1,
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.referenceCoverage).toEqual({
        scope: "indexed_candidates",
        state: "partial",
        reasons: ["parse_error"],
        affectedFiles: [consumerFile],
        unaccountedOccurrence: expect.objectContaining({ file: consumerFile }),
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  it("marks a failed SQL candidate parser-degraded on cold and incremental builds", async () => {
    useTypeScriptEngine("parser fault injection");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-parse-error-failed-sql-"));
    const definitionFile = path.join(root, "schema.sql").replace(/\\/g, "/");
    const candidateFile = path.join(root, "query.sql").replace(/\\/g, "/");
    const unrelatedFile = path.join(root, "unrelated.sql");
    const definition = "CREATE FUNCTION normalize_email(e text) RETURNS text AS $$ SELECT e $$ LANGUAGE sql;\n";
    const originalPrepare = filePrep.prepareSourceInput;
    const options = { cache: "disk" as const, threads: 1, useNativeWorkers: false };
    try {
      await fsp.writeFile(definitionFile, definition, "utf8");
      await fsp.writeFile(candidateFile, "SELECT normalize_email(email) FROM users;\n", "utf8");
      await fsp.writeFile(unrelatedFile, "SELECT 1;\n", "utf8");
      vi.spyOn(filePrep, "prepareSourceInput").mockImplementation(async (file, prepOptions) => {
        if (file.replace(/\\/g, "/") === candidateFile) throw new Error("injected SQL extraction failure");
        return await originalPrepare(file, prepOptions);
      });
      for (const incremental of [false, true]) {
        if (incremental) await fsp.writeFile(unrelatedFile, "SELECT 2;\n", "utf8");
        const index = incremental
          ? await buildProjectIndexIncremental(root, options)
          : await buildProjectIndex(root, options);
        const result = await findReferences(index, {
          file: definitionFile,
          line: 1,
          column: definition.indexOf("normalize_email") + 1,
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.referenceCoverage).toEqual({
          scope: "indexed_candidates",
          state: "partial",
          reasons: ["parser_degraded"],
          affectedFiles: [candidateFile],
        });
      }
    } finally {
      vi.restoreAllMocks();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps JSON-import member reference coverage complete and rename preview safe", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-parse-error-json-import-"));
    const definitionFile = path.join(root, "service.ts").replace(/\\/g, "/");
    const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
    const jsonFile = path.join(root, "settings.json").replace(/\\/g, "/");
    const definition = "export function service() { return 1; }\n";
    try {
      await fsp.writeFile(definitionFile, definition, "utf8");
      await fsp.writeFile(jsonFile, JSON.stringify({ enabled: true }), "utf8");
      await fsp.writeFile(
        consumerFile,
        `import { service } from "./service.js";\nimport settings from "./settings.json" with { type: "json" };\nexport const value = settings.enabled ? service() : 0;\n`,
        "utf8",
      );
      const index = await buildProjectIndex(root);
      const jsonModule = [...index.byFile.values()].find((module) => module.file === jsonFile);
      expect(jsonModule?.parseErrorRanges).toEqual([]);
      const result = await findReferences(index, {
        file: definitionFile,
        line: 1,
        column: definition.indexOf("service") + 1,
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.references.some((reference) => reference.file === consumerFile)).toBe(true);
      expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      const session = createAgentSession({ root, freshness: { policy: "check" } });
      const symbols = await workspaceSymbolsWithSession(session, { root, query: "service", exportedOnly: true });
      const target = symbols.symbols.find((symbol) => symbol.name === "service");
      expect(target).toBeDefined();
      const preview = await previewRenameWithSession(session, {
        root,
        handle: target!.handle,
        newName: "renamedService",
      });
      expect(preview.safe).toBe(true);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
