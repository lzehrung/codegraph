import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import { chunkSFCFile } from "../../src/chunking/chunk-sfc.js";
import { expectChunkInvariants, expectLayoutsAgree } from "../helpers/chunks.js";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const sample = (name: string) => fs.readFileSync(path.join(dirname, "samples", name), "utf8");

describe("chunkSFCFile", () => {
  it("chunks Vue single-file components across template/script/style blocks", () => {
    const chunks = chunkSFCFile({
      source: sample("vue.sample.vue"),
      filePath: "Component.vue",
      framework: "vue",
      minTokens: 1,
      maxTokens: 50,
    });
    expect(chunks.some((c) => c.type.startsWith("template"))).toBe(true);
    expect(chunks.some((c) => c.type.startsWith("script"))).toBe(true);
    expect(chunks.some((c) => c.type.startsWith("style"))).toBe(true);
  });

  it("chunks Svelte components with script and template segments", () => {
    const chunks = chunkSFCFile({
      source: sample("svelte.sample.svelte"),
      filePath: "Component.svelte",
      framework: "svelte",
      minTokens: 1,
      maxTokens: 50,
    });
    expect(chunks.some((c) => c.type.startsWith("script"))).toBe(true);
    expect(chunks.some((c) => c.type.startsWith("template"))).toBe(true);
  });
  it("keeps IDs for unchanged blocks when a preceding SFC block is inserted", () => {
    const unchangedSource = ['<script lang="ts">', "export const stable = 1;", "</script>"].join("\n");
    const sourceWithInsertion = ["<template><p>inserted</p></template>", unchangedSource].join("\n");
    const options = {
      filePath: "Component.vue",
      framework: "vue" as const,
      minTokens: 1,
      maxTokens: 100,
    };

    const before = chunkSFCFile({ ...options, source: unchangedSource });
    const after = chunkSFCFile({ ...options, source: sourceWithInsertion });
    const idsAfter = new Map(after.map((chunk) => [chunk.text, chunk.id]));

    for (const chunk of before) {
      expect(idsAfter.get(chunk.text)).toBe(chunk.id);
    }
  });

  it("partitions a component, with block chunks at offsets into the component and a split class's members below its head", () => {
    const source = [
      "<template>",
      "  <p>{{ label }}</p>",
      "</template>",
      "",
      '<script lang="ts">',
      "export class Store {",
      "  read() {",
      "    return 1;",
      "  }",
      "",
      "  write(value: number) {",
      "    return value;",
      "  }",
      "}",
      "</script>",
      "",
    ].join("\n");
    const chunks = chunkSFCFile({ source, filePath: "Store.vue", framework: "vue", minTokens: 1, maxTokens: 12 });

    // Tags and the text between blocks are misc chunks at depth 0; at 12 tokens the script's class splits.
    expect(
      chunks.map((chunk) => [chunk.type, chunk.name, chunk.depth, chunk.startLine, chunk.endLine, chunk.text]),
    ).toEqual([
      ["misc", undefined, 0, 1, 1, "<template>"],
      ["template:misc", undefined, 0, 1, 2, "\n  <p>{{ label }}</p>\n"],
      ["misc", undefined, 0, 3, 4, "</template>\n\n"],
      ["misc", undefined, 0, 5, 5, '<script lang="ts">'],
      ["script:class", "Store", 0, 5, 6, "\nexport class Store {\n"],
      ["script:method", "read", 1, 7, 10, "  read() {\n    return 1;\n  }\n\n"],
      ["script:method", "write", 1, 11, 14, "  write(value: number) {\n    return value;\n  }\n}\n"],
      ["misc", undefined, 0, 15, 15, "</script>\n"],
    ]);
    expect(chunks.slice(5, 7).map((chunk) => chunk.parentId)).toEqual([chunks[4]?.id, chunks[4]?.id]);
    expectChunkInvariants(source, chunks, "vue partition");

    // At the default budget the class is whole, and the nested layout overlays its methods with the same text.
    const nested = chunkSFCFile({ source, filePath: "Store.vue", framework: "vue", minTokens: 1, layout: "nested" });
    expect(
      nested.filter((chunk) => chunk.depth).map((chunk) => [chunk.name, chunk.startOffset, chunk.endOffset]),
    ).toEqual([
      ["read", chunks[5]?.startOffset, chunks[5]?.endOffset],
      ["write", chunks[6]?.startOffset, chunks[6]?.endOffset],
    ]);
    expectChunkInvariants(source, nested, "vue nested", "nested");
    const partition = chunkSFCFile({ source, filePath: "Store.vue", framework: "vue", minTokens: 1 });
    expectLayoutsAgree(partition, nested, "vue");
  });
});
