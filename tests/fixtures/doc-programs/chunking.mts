import { readFileSync } from "node:fs";
import { chunkPath } from "@lzehrung/codegraph-core";

const root = process.cwd();
const file = "src/handler.ts";
const before = readFileSync(`${root}/${file}`, "utf8");
// The edit adds one small function above `validateLine`.
const after = before.replace(
  "function validateLine",
  "function isBlank(text: string): boolean {\n  return !text.trim();\n}\n\nfunction validateLine",
);

// A fixed split cuts every 150 characters, wherever that falls.
const fixed = (text: string) => text.match(/[^]{1,150}/g) ?? [];
const fixedBefore = new Set(fixed(before));
const fixedNew = fixed(after).filter((piece) => !fixedBefore.has(piece));

// A semantic split cuts at declarations, and an ID covers a chunk's text.
const budget = { root, file, minTokens: 20, maxTokens: 60 };
const chunksBefore = await chunkPath({ ...budget, source: before });
const chunksAfter = await chunkPath({ ...budget, source: after });
const idsBefore = new Set(chunksBefore.map((chunk) => chunk.id));
const chunksNew = chunksAfter.filter((chunk) => !idsBefore.has(chunk.id));

console.log(`Fixed pieces:    ${fixedNew.length} of ${fixed(after).length} are new and need embedding`);
console.log(`Semantic chunks: ${chunksNew.length} of ${chunksAfter.length} are new and need embedding`);
for (const chunk of chunksNew) {
  console.log(`  lines ${chunk.startLine}-${chunk.endLine}: ${chunk.kind} ${chunk.name}`);
}
