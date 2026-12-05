import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import prepareQueryIndexWorkerTask from "../src/agent/query-index/query-index-worker.js";
import { LANG_CONFIGS } from "../src/bootstrap/tree-sitter-languages.js";
import {
  buildQueryTextChunks,
  MAX_QUERY_INDEX_TEXT_BYTES,
  prepareQueryIndexFile,
} from "../src/agent/query-index/content.js";

const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function createRoot(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-query-prepare-"));
  roots.push(root);
  for (const [relative, source] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, source, "utf8");
  }
  return root;
}

describe("prepareQueryIndexWorkerTask", () => {
  it("prepares relative path, sourceIdentity, byteLength, and chunk ranges", async () => {
    const root = await createRoot({
      "src/hello.ts": "export function hello() {\n  return 1;\n}\n",
    });
    const prepared = await prepareQueryIndexWorkerTask({
      projectRoot: root,
      relativePath: "src/hello.ts",
      sourceIdentity: "identity-hello",
    });
    expect(prepared).not.toBeNull();
    expect(prepared).toMatchObject({
      path: "src/hello.ts",
      sourceIdentity: "identity-hello",
      sourceRead: true,
    });
    expect(prepared!.byteLength).toBeGreaterThan(0);
    expect(prepared!.chunks.length).toBeGreaterThan(0);
    for (const chunk of prepared!.chunks) {
      expect(chunk.startLine).toBeGreaterThan(0);
      expect(chunk.endLine).toBeGreaterThanOrEqual(chunk.startLine);
    }
  });

  it("returns null when the relative file is missing", async () => {
    const root = await createRoot({ "src/present.ts": "export const present = true;\n" });
    const prepared = await prepareQueryIndexWorkerTask({
      projectRoot: root,
      relativePath: "src/missing.ts",
      sourceIdentity: "missing",
    });
    expect(prepared).toBeNull();
  });
});

describe("prepareQueryIndexFile branches", () => {
  it("skips source read for oversize files", async () => {
    const root = await createRoot({ "big.txt": "x" });
    const absolutePath = path.join(root, "big.txt");
    const handle = await fs.open(absolutePath, "w");
    try {
      await handle.truncate(MAX_QUERY_INDEX_TEXT_BYTES + 1);
    } finally {
      await handle.close();
    }
    const prepared = await prepareQueryIndexFile({
      absolutePath,
      path: "big.txt",
      sourceIdentity: "big",
    });
    expect(prepared).toMatchObject({
      path: "big.txt",
      sourceIdentity: "big",
      sourceRead: false,
      byteLength: MAX_QUERY_INDEX_TEXT_BYTES + 1,
      lineCount: 0,
      chunks: [],
    });
    expect(brotliDecompressSync(prepared!.chunkText).length).toBe(0);
  });

  it("compresses a file's chunk texts as one exact-size block whose byte ranges hold each chunk's text", async () => {
    const source = "export const 日本 = 'café';\nexport function emoji() {\n  return '😀';\n}\n";
    const root = await createRoot({ "src/unicode.ts": source });
    const absolutePath = path.join(root, "src/unicode.ts");
    const prepared = await prepareQueryIndexFile({ absolutePath, path: "src/unicode.ts", sourceIdentity: "unicode" });
    expect(prepared).not.toBeNull();
    // A compressed field owns exactly its bytes, so a worker's structured clone copies no spare buffer capacity.
    for (const field of [prepared!.normalizedText, prepared!.chunkText]) {
      expect(field.buffer.byteLength).toBe(field.byteLength);
    }
    const expected = buildQueryTextChunks(absolutePath, source);
    expect(expected.length).toBeGreaterThan(1);
    const block = brotliDecompressSync(prepared!.chunkText);
    expect(prepared!.chunks.map((chunk) => block.toString("utf8", chunk.textStart, chunk.textEnd))).toEqual(
      expected.map((chunk) => chunk.text),
    );
    expect(prepared!.chunks.at(-1)?.textEnd).toBe(block.length);
    expect(prepared!.chunks.some((chunk) => "text" in chunk)).toBe(false);
  });

  it("falls back to line chunks when semantic chunking throws", async () => {
    const root = await createRoot({
      "src/fallback.ts": "const a = 1;\nconst b = 2;\n",
    });
    const chunking = await import("../src/chunking/chunk-file.js");
    vi.spyOn(chunking, "linkedChunksOfFile").mockImplementation(() => {
      throw new Error("semantic chunk boom");
    });
    const prepared = await prepareQueryIndexFile({
      absolutePath: path.join(root, "src/fallback.ts"),
      path: "src/fallback.ts",
      sourceIdentity: "fallback",
    });
    expect(prepared?.sourceRead).toBe(true);
    expect(prepared?.chunks.some((chunk) => chunk.kind === "line")).toBe(true);
  });

  it("falls back to line chunks when the chunk query cannot run", () => {
    const language = LANG_CONFIGS.typescript!;
    const queryText = language.queryText;
    // The chunker answers a failed query with text chunks; the index keeps one chunk per line instead.
    language.queryText = "(no_such_node) @chunk.block.x";
    try {
      const chunks = buildQueryTextChunks("src/fallback.ts", "const a = 1;\nconst b = 2;\n");
      expect(chunks.map((chunk) => [chunk.kind, chunk.text])).toEqual([
        ["line", "const a = 1;"],
        ["line", "const b = 2;"],
        ["line", ""],
      ]);
    } finally {
      language.queryText = queryText;
    }
  });

  it("keeps a declaration of up to 320 estimated tokens in one search chunk and splits a larger one", () => {
    // About 270 and 420 estimated tokens.
    const source = (
      [
        ["medium", 25],
        ["large", 40],
      ] as const
    )
      .map(([name, lines]) =>
        [
          `export function ${name}(values: number[]) {`,
          "  let total = 0;",
          ...Array.from({ length: lines }, (_, index) => `  total += values[${index}] * 2;`),
          "  return total;",
          "}",
          "",
        ].join("\n"),
      )
      .join("");
    const chunks = buildQueryTextChunks("src/sizes.ts", source);

    expect(chunks.filter((chunk) => chunk.name === "medium").map((chunk) => [chunk.startLine, chunk.endLine])).toEqual([
      [1, 29],
    ]);
    expect(chunks.filter((chunk) => chunk.name === "large").length).toBeGreaterThan(1);
  });

  it("returns null on read/stat errors", async () => {
    const prepared = await prepareQueryIndexFile({
      absolutePath: path.join(os.tmpdir(), "cg-query-prepare-missing", "nope.ts"),
      path: "nope.ts",
      sourceIdentity: "err",
    });
    expect(prepared).toBeNull();
  });
});
