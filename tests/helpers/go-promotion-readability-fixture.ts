import { writeFile } from "node:fs/promises";
import { expect } from "vitest";
import { createAgentSession } from "../../src/agent/session.js";
import { buildSymbolGraphDetailed } from "../../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../../src/indexer/build-cache.js";
import { withBatch3Fixture } from "./csharp-java-batch3-fixture.js";
import { byEngine } from "./engine.js";
import { coldSnapshot, detailedEdges, probeAnswers } from "./warm-builds.js";

const GENERATED = "p/generated.go";
const USE = "p/use.go";
const CLIENT = "cmd/main.go";
const READABLE = "package p\nvar Generated = 1\n";
const deep = `${"(".repeat(700)}1${")".repeat(700)}`;
const UNREADABLE = `package p\nvar Generated = ${deep}\n`;
const sources = {
  "go.mod": "module example.com/promotion\n\ngo 1.22\n",
  "p/core.go": "package p\ntype Core struct{}\nfunc (Core) Run() int { return 1 }\n",
  "p/widget.go": "package p\ntype Widget struct{ Core }\n",
  "other/decoy.go": "package other\ntype Widget struct{}\nfunc (Widget) Run() int { return 2 }\n",
  [USE]: "package p\nfunc Call(w Widget) int { return w.Run() }\n",
  [CLIENT]: 'package main\nimport "example.com/promotion/p"\nfunc Main(w p.Widget) int { return w.Run() }\n',
};
export const GO_PROMOTION_UNREADABLE_SOURCES = { ...sources, [GENERATED]: UNREADABLE };
export const GO_PROMOTED_METHOD = { file: "p/core.go", line: 3, token: "Run" };
export const GO_PROMOTED_CALL = { file: USE, line: 2, token: "Run" };
export const GO_PROMOTED_IMPORT_CALL = { file: CLIENT, line: 3, token: "Run" };
const decoy = { file: "other/decoy.go", line: 3, token: "Run" };

export async function expectGoPromotionReadabilityTransitions(cache: "memory" | "disk"): Promise<void> {
  await withBatch3Fixture(
    "cg-go-promotion-readability-",
    { ...sources, [GENERATED]: READABLE },
    async ({ root, files }) => {
      const scopedFiles = new Set(Object.values(files));
      scopedFiles.delete(files[GENERATED]!);
      const options = { cache, threads: 1, logLevel: "silent" } as const;
      const session = createAgentSession({ root, buildOptions: options });
      try {
        for (const generated of [READABLE, UNREADABLE, READABLE]) {
          await writeFile(files[GENERATED]!, generated);
          session.invalidate();
          const warm = await session.loadProject();
          const cold = await coldSnapshot(root);
          const sites = {
            uses: [GO_PROMOTED_CALL, GO_PROMOTED_IMPORT_CALL],
            declarations: [GO_PROMOTED_METHOD, decoy],
            rename: false,
          };
          const expected = await probeAnswers(root, cold, sites);
          expect(await probeAnswers(root, warm, sites)).toEqual(expected);
          if (cache === "disk") {
            closeDiskCacheDatabase(root, options);
            const reopened = await createAgentSession({ root, buildOptions: options }).loadProject();
            expect(await probeAnswers(root, reopened, sites)).toEqual(expected);
          }
          const readable = generated === READABLE;
          const target = "p/core.go:3:13";
          const use = "p/use.go:2:36";
          const importedUse = "cmd/main.go:3:38";
          const proven = byEngine("a Go package file known only by its words", readable, true);
          expect(expected.gotos).toEqual(proven ? [target, target] : ["not_found", "not_found"]);
          expect(expected.references[0]).toEqual({
            coverage: readable ? "complete" : "partial",
            sites: proven ? [importedUse, target, use] : [target],
          });
          expect(expected.references[1]).toMatchObject({ sites: ["other/decoy.go:3:15"] });
          const calls = proven
            ? [`cmd/main.go:Main -> p/core.go:Run @${importedUse}`, `p/use.go:Call -> p/core.go:Run @${use}`]
            : [];
          expect(expected.calls).toEqual(calls);
          const scoped = await buildSymbolGraphDetailed(warm.index, { files: scopedFiles, logLevel: "silent" });
          expect(detailedEdges(root, scoped, "calls")).toEqual(calls);
        }
      } finally {
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
      }
    },
  );
}
