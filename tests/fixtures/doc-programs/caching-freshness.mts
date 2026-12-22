import { readFile, writeFile } from "node:fs/promises";
import { createAgentSession, workspaceSymbolsWithSession } from "@lzehrung/codegraph-core/agent";

const root = process.cwd();
const file = `${root}/src/pricing.ts`;
const original = await readFile(file, "utf8");
const session = createAgentSession({ root });
const freshness = async () => (await workspaceSymbolsWithSession(session, { root, query: "priceWithTax" })).freshness;

try {
  console.log("first call:       ", JSON.stringify(await freshness()));
  await writeFile(file, `${original}// edited\n`);
  session.markChanged?.();
  console.log("after an edit:    ", JSON.stringify(await freshness()));
  session.invalidate();
  console.log("after invalidate: ", JSON.stringify(await freshness()));
} finally {
  await writeFile(file, original);
  session.invalidate();
}
