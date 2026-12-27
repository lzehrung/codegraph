import fsp from "node:fs/promises";
import path from "node:path";
import v8 from "node:v8";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import { createCodegraphMcpHandlers } from "../src/mcp/handlers.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

afterEach(() => vi.unstubAllEnvs());

describe("a session that goes on for long", () => {
  // Whatever keeps the state of an earlier refresh keeps its maps. Counting them needs no measure of memory.
  it.each(["rust", "typescript"])("keeps nothing of earlier refreshes with the %s engine", async (engine) => {
    vi.stubEnv("CODEGRAPH_ENGINE", engine);
    const root = await createTempProjectRoot("cg-session-memory-", [
      { path: "package.json", contents: '{ "name": "app", "type": "module" }\n' },
      { path: "tsconfig.json", contents: '{ "compilerOptions": { "strict": true } }\n' },
      { path: "lib.ts", contents: "export const kept = 1;\n" },
      { path: "main.ts", contents: 'import { kept } from "./lib";\nimport "./missing.json";\nkept;\n' },
    ]);
    const session = createAgentSession({
      root,
      buildOptions: { cache: "memory", useNativeWorkers: false, logLevel: "silent" },
      freshness: { policy: "auto" },
    });
    const handlers = createCodegraphMcpHandlers({ root, session });
    let edits = 0;
    const edit = async (times: number): Promise<number> => {
      for (let time = 0; time < times; time += 1) {
        edits += 1;
        await fsp.writeFile(path.join(root, "lib.ts"), `export const kept = 1;\nexport const added${edits} = 1;\n`);
        session.markChanged?.();
        const found = await handlers.goto({ file: "lib.ts", line: 2, column: 14 });
        expect(JSON.stringify(found)).toContain(`added${edits}`);
        if (time % 5 === 0) await session.loadProject();
      }
      // What a refresh looked at stays until the end of the turn.
      await new Promise((resolve) => setTimeout(resolve, 0));
      return v8.queryObjects(Map, { format: "count" });
    };
    try {
      const before = await edit(10);
      const after = await edit(20);
      expect(after - before).toBeLessThan(10);
    } finally {
      handlers.dispose();
      session.invalidate();
    }
  });
});
