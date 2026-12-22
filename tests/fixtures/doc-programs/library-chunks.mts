import { chunkIdAt, chunkPath } from "@lzehrung/codegraph-core";

const options = { root: process.cwd(), file: "src/repository.ts", minTokens: 20, maxTokens: 60 };
const chunks = await chunkPath(options);
const changedId = await chunkIdAt({ ...options, at: { line: 16 } });

for (const { id, startLine, endLine, kind, names = [] } of chunks) {
  const label = names.length ? `${kind} ${names.join(", ")}` : kind;
  console.log(`lines ${startLine}-${endLine}: ${label}${id === changedId ? "   <- line 16" : ""}`);
}
