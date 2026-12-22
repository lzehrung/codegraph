import {
  createAgentSession,
  findCallersWithSession,
  workspaceSymbolsWithSession,
} from "@lzehrung/codegraph-core/agent";

const root = process.cwd();
const session = createAgentSession({ root });
try {
  const found = await workspaceSymbolsWithSession(session, { root, query: "priceWithTax", limit: 5 });
  const handle = found.symbols[0]?.handle;
  if (!handle) throw new Error("No symbol matches priceWithTax.");

  // The second call reuses the index that the first call built.
  const callers = await findCallersWithSession(session, { root, handle, depth: 2 });
  console.log(`handle: ${handle}`);
  console.log(`freshness: ${callers.freshness.state}`);
  for (const { depth, symbol } of callers.entries) {
    console.log(`depth ${depth}: ${symbol.name} in ${symbol.location.file}`);
  }
} finally {
  session.invalidate();
}
