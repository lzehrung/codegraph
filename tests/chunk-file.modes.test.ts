import { describe, expect, it } from "vitest";

import { LANG_CONFIGS } from "../src/bootstrap/tree-sitter-languages.js";
import { chunkFile } from "../src/chunking/chunk-file.js";
import { chunkSFCFile } from "../src/chunking/chunk-sfc.js";
import { chunkTextFile } from "../src/chunking/chunk-text-file.js";
import { chunksOf } from "./helpers/chunks.js";

describe("chunk mode and fallback", () => {
  it("marks grammar chunks of a clean parse without a fallback", () => {
    const source = "export function ok() {\n  return 1;\n}\n";
    const chunks = chunksOf("typescript", source);

    expect(chunks.map((chunk) => [chunk.type, chunk.text, chunk.mode, chunk.fallback])).toEqual([
      ["function", source, "grammar", undefined],
    ]);
  });

  it("reports a parse error on every chunk of a file with syntax errors", () => {
    const source = [
      "export function ok() {",
      "  return 1;",
      "}",
      "",
      "export function bad( {",
      "  if (x {",
      "    return;",
      "}",
      "",
    ].join("\n");
    const chunks = chunksOf("typescript", source);

    expect(chunks.find((chunk) => chunk.name === "ok")?.text).toBe("export function ok() {\n  return 1;\n}\n\n");
    expect(new Set(chunks.map((chunk) => chunk.mode))).toEqual(new Set(["grammar"]));
    for (const chunk of chunks) {
      expect(chunk.fallback?.kind, chunk.text).toBe("parse-error");
      expect(chunk.fallback?.reason, chunk.text).toMatch(/^the grammar found \d+ syntax errors?, the first on line 5;/);
    }
  });

  it("chunks the file as text and reports why when the chunk query cannot run", () => {
    const language = { ...LANG_CONFIGS.typescript!, queryText: "(no_such_node) @chunk.block.x" };
    const source = "export function ok() {\n  return 1;\n}\n";
    const chunks = chunkFile({ language, source, filePath: "broken-query.ts", minTokens: 1 });

    expect(chunks.map((chunk) => [chunk.type, chunk.text, chunk.mode, chunk.fallback?.kind])).toEqual([
      ["text", source, "text", "query-failure"],
    ]);
    expect(chunks[0]?.fallback?.reason).toContain("no_such_node");
  });

  it("marks text chunks as text without a fallback", () => {
    const source = '{"name":"codegraph"}\n';
    expect(
      chunkTextFile({ source, languageId: "json" }).map((chunk) => [chunk.text, chunk.mode, chunk.fallback]),
    ).toEqual([[source, "text", undefined]]);
  });

  it("reports the fallback of an SFC block without a chunking grammar", () => {
    const source = [
      '<script setup lang="ts">',
      "export function load() {",
      "  return 1;",
      "}",
      "</script>",
      "",
      '<style lang="stylus">',
      ".app",
      "  color red",
      "</style>",
      "",
    ].join("\n");
    const chunks = chunkSFCFile({ source, filePath: "App.vue", framework: "vue", minTokens: 1, maxTokens: 400 });

    const load = chunks.find((chunk) => chunk.name === "load");
    expect([load?.text, load?.mode, load?.fallback]).toEqual([
      "\nexport function load() {\n  return 1;\n}\n",
      "grammar",
      undefined,
    ]);
    const style = chunks.find((chunk) => chunk.type.startsWith("style:"));
    expect([style?.text, style?.mode, style?.fallback]).toEqual([
      "\n.app\n  color red\n",
      "text",
      { kind: "no-grammar", reason: "the vue style block has no chunking grammar; chunked as text" },
    ]);
  });
});
