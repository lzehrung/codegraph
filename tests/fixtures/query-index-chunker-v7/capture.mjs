// Writes sidecar.sqlite: the search store that a chunker version 7 build of Codegraph keeps for ./project, read by the
// chunker version 7 upgrade test in tests/query-index.test.ts.
// Usage: node tests/fixtures/query-index-chunker-v7/capture.mjs <dist directory of a chunker version 7 build>
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dist = process.argv[2];
if (!dist) throw new Error("Usage: node capture.mjs <dist directory of a chunker version 7 build>");
const load = (part) => import(pathToFileURL(path.resolve(dist, part)).href);
const { createAgentSession, searchCodegraphWithSession } = await load("agent.js");
const { disposeSessionQueryIndex } = await load("agent/query-index/session-store.js");
const { resolveQueryIndexPaths } = await load("agent/query-index/paths.js");
const { QUERY_INDEX_CHUNKER_VERSION } = await load("agent/query-index/content.js");
const { SqliteDatabase } = await load("sqlite-driver.js");
if (String(QUERY_INDEX_CHUNKER_VERSION) !== "7") {
  throw new Error(`Expected chunker version 7, found ${QUERY_INDEX_CHUNKER_VERSION}`);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "cg-capture-v7-"));
try {
  const root = path.join(scratch, "project");
  await fs.cp(path.join(here, "project"), root, { recursive: true });
  const session = createAgentSession({
    root,
    buildOptions: { cache: "disk", cacheDir: path.join(scratch, "cache"), useNativeWorkers: false },
  });
  await searchCodegraphWithSession(session, { root, query: "orbitalBeacon", mode: "text", limit: 50 });
  const { sidecar } = resolveQueryIndexPaths((await session.loadProject()).index.cacheRootDir);
  disposeSessionQueryIndex(session);
  const target = path.join(here, "sidecar.sqlite");
  await fs.rm(target, { force: true });
  const database = new SqliteDatabase(sidecar);
  try {
    database.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  } finally {
    database.close();
  }
} finally {
  await fs.rm(scratch, { recursive: true, force: true });
}
