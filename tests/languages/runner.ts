import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeAll } from "vitest";
import { chunkFile, type Chunk } from "../../src/chunking/chunk-file.js";
import { LANG_CONFIGS } from "../../src/bootstrap/tree-sitter-languages.js";
import { expectChunkInvariants, expectLayoutsAgree } from "../helpers/chunks.js";
import type {
  ChunkExpectation,
  DependencyGraphExpectation,
  ExactReferencesExpectation,
  ExactSymbolExpectation,
  LanguageTestDefinition,
} from "./types.js";
import { createTestIndexFromFiles, createTestIndexFromPath } from "../test-utils.js";
import { collectGraph, findReferences, goToDefinition, listSymbols } from "../../src/index.js";
import type { ProjectIndex } from "../../src/index.js";
import type { Edge, Graph } from "../../src/types.js";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const tokenize = (text: string) => (text.trim() ? text.trim().split(/\s+/).length : 0);

function symbolKey(symbol: { name: string; kind?: string }): string {
  return symbol.kind ? `${symbol.name}\0${symbol.kind}` : `${symbol.name}\0`;
}

function sortedKeys(keys: string[]): string[] {
  return [...keys].sort((left, right) => left.localeCompare(right));
}

function assertExactChunks(chunks: ReturnType<typeof chunkFile>, expected: ChunkExpectation[]) {
  expect(chunks).toHaveLength(expected.length);
  for (let index = 0; index < expected.length; index += 1) {
    const actual = chunks[index]!;
    const want = expected[index]!;
    expect(actual.type, `chunk[${index}].type`).toBe(want.type);
    expect(actual.kind, `chunk[${index}].kind`).toBe(want.kind);
    if (want.name !== undefined) {
      expect(actual.name, `chunk[${index}].name`).toBe(want.name);
    } else {
      expect(actual.name, `chunk[${index}].name`).toBeUndefined();
    }
    const wantNames = want.names ?? (want.name !== undefined ? [want.name] : []);
    expect(actual.names, `chunk[${index}].names`).toEqual(wantNames);
    if (want.startLine !== undefined) {
      expect(actual.startLine, `chunk[${index}].startLine`).toBe(want.startLine);
    }
    if (want.endLine !== undefined) {
      expect(actual.endLine, `chunk[${index}].endLine`).toBe(want.endLine);
    }
    if (want.text !== undefined) {
      expect(actual.text, `chunk[${index}].text`).toBe(want.text);
    }
    if (want.tokenCount !== undefined) {
      expect(actual.tokenCount, `chunk[${index}].tokenCount`).toBe(want.tokenCount);
    }
  }
}

export function runLanguageTests(def: LanguageTestDefinition) {
  describe(`Language: ${def.id}`, () => {
    for (const sample of def.samples ?? []) {
      it(sample.name, () => {
        const config = LANG_CONFIGS[def.id];
        if (!config) {
          throw new Error(`Language config not found for ${def.id}`);
        }

        let source = sample.source;
        let filePath = `test.${def.id}`;

        if (sample.sourceFile) {
          const fullPath = path.join(dirname, "samples", sample.sourceFile);
          source = fs.readFileSync(fullPath, "utf8");
          filePath = sample.sourceFile;
        }

        if (source === undefined) {
          throw new Error(`No source provided for sample ${sample.name}`);
        }

        const options = {
          language: config,
          source: source.trimStart(),
          filePath,
          minTokens: sample.options?.minTokens ?? 1,
          maxTokens: sample.options?.maxTokens ?? 1000,
          tokenizer: tokenize,
        };
        // The nested layout lists every declaration the language captures; the default partition is the same list
        // without the declarations inside a whole chunk.
        const nested = chunkFile({ ...options, layout: "nested" });
        assertExactChunks(nested, sample.exactChunks);
        const partition = chunkFile(options);
        const shapeOf = (chunk: Chunk) => [
          chunk.id,
          chunk.type,
          chunk.kind,
          chunk.name,
          chunk.names,
          chunk.startLine,
          chunk.endLine,
          chunk.text,
        ];
        const isOverlay = (chunk: Chunk) =>
          nested.some(
            (other) =>
              other !== chunk && other.startOffset! <= chunk.startOffset! && chunk.endOffset! <= other.endOffset!,
          );
        expect(partition.map(shapeOf)).toEqual(nested.filter((chunk) => !isOverlay(chunk)).map(shapeOf));
        expectChunkInvariants(options.source, partition, `${def.id} partition`);
        expectChunkInvariants(options.source, nested, `${def.id} nested`, "nested");
        expectLayoutsAgree(partition, nested, def.id);
      });
    }

    if (def.parity) {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", def.parity.sampleDir);
      let index: ProjectIndex;
      let graph: Graph;

      const normalizePath = (p: string) => p.replace(/\\/g, "/");
      const resolveSamplePath = (p: string) => normalizePath(path.join(samplePath, p));
      const edgeIdentity = (edge: Edge): string => {
        const kind = edge.typeOnly ? "type-only" : "runtime";
        if (edge.to.type === "external") {
          return `${edge.from}|external|${edge.to.name}|${kind}`;
        }
        return `${edge.from}|file|${edge.to.path}|${kind}`;
      };

      const expectationIdentity = (expectation: DependencyGraphExpectation): string => {
        const from = resolveSamplePath(expectation.from);
        const kind = expectation.typeOnly ? "type-only" : "runtime";
        if (expectation.to.type === "external") {
          return `${from}|external|${expectation.to.name}|${kind}`;
        }
        return `${from}|file|${resolveSamplePath(expectation.to.path)}|${kind}`;
      };

      const matchEdge = (edge: Edge, expectation: DependencyGraphExpectation) => {
        return edgeIdentity(edge) === expectationIdentity(expectation);
      };

      const collectParityFiles = () => {
        const files = new Set<string>();
        const addFile = (filePath: string) => {
          files.add(resolveSamplePath(filePath));
        };
        for (const expectation of def.parity!.exact.dependencyGraph ?? []) {
          addFile(expectation.from);
          if (expectation.to.type === "file") {
            addFile(expectation.to.path);
          }
        }
        for (const expectation of def.parity!.absentDependencyGraph ?? []) {
          addFile(expectation.from);
          if (expectation.to.type === "file") {
            const targetFile = resolveSamplePath(expectation.to.path);
            if (fs.existsSync(targetFile)) {
              files.add(targetFile);
            }
          }
        }
        for (const expectation of def.parity!.exact.symbols ?? []) {
          addFile(expectation.file);
        }
        for (const expectation of def.parity!.goToDefinition ?? []) {
          addFile(expectation.file);
          if (expectation.expectedDefinition) {
            addFile(expectation.expectedDefinition.file);
          }
        }
        for (const expectation of def.parity!.exact.references ?? []) {
          addFile(expectation.file);
          if (expectation.expectedStatus !== "not_found") {
            for (const site of expectation.references) {
              addFile(site.file);
            }
          }
        }
        return Array.from(files);
      };

      beforeAll(async () => {
        const parityFiles = collectParityFiles();
        index = parityFiles.length
          ? await createTestIndexFromFiles(samplePath, parityFiles)
          : await createTestIndexFromPath(samplePath);
        graph = parityFiles.length ? await collectGraph(samplePath, parityFiles) : index.graph;
      });

      const assertExactDependencyGraph = (expectations: DependencyGraphExpectation[]) => {
        it("builds the exact dependency graph", () => {
          expect(sortedKeys(graph.edges.map(edgeIdentity))).toEqual(sortedKeys(expectations.map(expectationIdentity)));
        });
      };

      if (def.parity.exact.dependencyGraph) {
        assertExactDependencyGraph(def.parity.exact.dependencyGraph);
      }

      // Captured before the callback: narrowing on def.parity does not reach into it.
      const absentDependencyGraph = def.parity.absentDependencyGraph;
      if (absentDependencyGraph) {
        it("does not build unsupported dependency graph edges", () => {
          for (const expectation of absentDependencyGraph) {
            const found = graph.edges.some((edge) => matchEdge(edge, expectation));
            expect(found).toBe(false);
          }
        });
      }

      const assertExactSymbols = (expectations: ExactSymbolExpectation[]) => {
        it("extracts the exact symbol set", () => {
          for (const expectation of expectations) {
            const filePath = resolveSamplePath(expectation.file);
            const actual = listSymbols(index, { file: filePath }).map((symbol) =>
              symbol.kind ? { name: symbol.name, kind: symbol.kind } : { name: symbol.name },
            );
            const expected = expectation.symbols.map((symbol) =>
              symbol.kind ? { name: symbol.name, kind: symbol.kind } : { name: symbol.name },
            );
            expect(sortedKeys(actual.map(symbolKey))).toEqual(sortedKeys(expected.map(symbolKey)));
          }
        });
      };

      if (def.parity.exact.symbols) {
        assertExactSymbols(def.parity.exact.symbols);
      }

      for (const expectation of def.parity.goToDefinition ?? []) {
        it(expectation.name, async () => {
          const filePath = resolveSamplePath(expectation.file);
          const result = await goToDefinition(index, {
            file: filePath,
            line: expectation.line,
            column: expectation.column,
          });
          const status = expectation.expectedStatus ?? "ok";
          if (status === "not_found") {
            expect(result.status).toBe("not_found");
            return;
          }
          expect(result.status).toBe("ok");
          if (result.status === "ok" && expectation.expectedDefinition) {
            expect(result.definition.file).toBe(resolveSamplePath(expectation.expectedDefinition.file));
            expect(result.definition.range.start.line).toBe(expectation.expectedDefinition.line);
          }
        });
      }

      const assertExactReferences = (expectations: ExactReferencesExpectation[]) => {
        for (const expectation of expectations) {
          it(expectation.name, async () => {
            const filePath = resolveSamplePath(expectation.file);
            const result = await findReferences(index, {
              file: filePath,
              line: expectation.line,
              column: expectation.column,
            });
            const status = expectation.expectedStatus ?? "ok";
            if (status === "not_found") {
              expect(result.status).toBe("not_found");
              return;
            }
            expect(result.status).toBe("ok");
            if (result.status === "ok") {
              if (!expectation.references?.length) {
                throw new Error(
                  "exact.references identity form requires at least one expected site; an empty or missing list cannot assert zero references",
                );
              }
              const referenceIdentity = (file: string, line: number) => `${file}:${line}`;
              const actual = new Set(
                result.references.map((reference) =>
                  referenceIdentity(normalizePath(reference.file), reference.range.start.line),
                ),
              );
              const expected = new Set(
                expectation.references.map((site) => referenceIdentity(resolveSamplePath(site.file), site.line)),
              );
              expect(sortedKeys(Array.from(actual))).toEqual(sortedKeys(Array.from(expected)));
            }
          });
        }
      };

      if (def.parity.exact.references) {
        assertExactReferences(def.parity.exact.references);
      }
    }
  });
}
