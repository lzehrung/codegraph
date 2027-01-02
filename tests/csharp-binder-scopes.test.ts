import fsp from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  type ProjectIndex,
} from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { CSHARP_BINDER_SOURCE, CSHARP_BINDERS } from "./helpers/csharp-binder-fixture.js";
import { eachIndexMode, withBatch3Fixture } from "./helpers/csharp-java-batch3-fixture.js";

const SOURCES = { "Binders.cs": CSHARP_BINDER_SOURCE };
const positionKey = ([line, column]: readonly [number, number]): string => `${line}:${column}`;

describe("C# lexical binder consumers", () => {
  it("keeps Roslyn's field, parameter, local, pattern, and query bindings separate", async () => {
    await withBatch3Fixture("cg-csharp-binder-consumers-", SOURCES, async (fixture) => {
      const file = fixture.files["Binders.cs"]!;
      await eachIndexMode(fixture, async (index) => {
        expect(index.byFile.get(fileIdentityKey(file))?.parseErrorRanges).toEqual([]);
        for (const { declaration, uses } of CSHARP_BINDERS) {
          const [line, column] = declaration;
          for (const [useLine, useColumn] of uses) {
            const goto = await goToDefinition(index, { file, line: useLine, column: useColumn });
            expect(goto.status, `${useLine}:${useColumn}`).toBe("ok");
            if (goto.status === "ok") {
              expect([goto.definition.range.start.line, goto.definition.range.start.column]).toEqual(declaration);
            }
          }
          const refs = await findReferences(index, { file, line, column });
          expect(refs.status, `${line}:${column}`).toBe("ok");
          if (refs.status !== "ok") continue;
          expect(refs.referenceCoverage.state, `${line}:${column}`).toBe("complete");
          expect(refs.references.map((ref) => `${ref.range.start.line}:${ref.range.start.column}`).sort()).toEqual(
            [declaration, ...uses].map(positionKey).sort(),
          );
        }
        const ordinaryForeach = await goToDefinition(index, { file, line: 77, column: 89 });
        expect(ordinaryForeach.status).toBe("ok");
        if (ordinaryForeach.status === "ok") {
          expect([ordinaryForeach.definition.range.start.line, ordinaryForeach.definition.range.start.column]).toEqual([
            77, 56,
          ]);
        }
        const graph = await buildSymbolGraphDetailed(index);
        const edges = graph.edges
          .filter((edge) => edge.label === "calls" || edge.label === "references" || edge.label === "instantiates")
          .map((edge) => [
            edge.label,
            graph.nodes.get(edge.from)?.name,
            graph.nodes.get(edge.to)?.name,
            edge.site?.range.start.line,
            edge.site?.range.start.column,
          ]);
        expect(edges).toEqual([["calls", "Anonymous", "f", 12, 12]]);
      });
    });
  });

  it("keeps cold and reopened answers equal through edits, renames, deletion, and restoration", async () => {
    await withBatch3Fixture("cg-csharp-binder-cache-", SOURCES, async (fixture) => {
      const original = fixture.files["Binders.cs"]!;
      const renamed = path.join(fixture.root, "Renamed.cs");
      let file = original;
      let deleted = false;
      const describeIndex = async (index: ProjectIndex): Promise<unknown> => {
        if (deleted) return index.byFile.has(fileIdentityKey(file));
        const results = [];
        for (const row of [CSHARP_BINDERS[0]!, CSHARP_BINDERS[1]!, CSHARP_BINDERS[9]!, CSHARP_BINDERS[19]!]) {
          const [line, column] = row.declaration;
          const refs = await findReferences(index, { file, line, column });
          const [useLine, useColumn] = row.uses[0]!;
          const goto = await goToDefinition(index, { file, line: useLine, column: useColumn });
          results.push({
            goto:
              goto.status === "ok"
                ? [goto.definition.range.start.line, goto.definition.range.start.column]
                : goto.status,
            coverage: refs.status === "ok" ? refs.referenceCoverage.state : refs.status,
            refs:
              refs.status === "ok" ? refs.references.map((ref) => [ref.range.start.line, ref.range.start.column]) : [],
          });
        }
        const graph = await buildSymbolGraphDetailed(index);
        return {
          results,
          edges: graph.edges.map((edge) => [
            edge.label,
            graph.nodes.get(edge.from)?.name,
            graph.nodes.get(edge.to)?.name,
          ]),
        };
      };
      const check = async (): Promise<void> => {
        const cold = await buildProjectIndex(fixture.root, { cache: "off", threads: 1 });
        const warm = await buildProjectIndexIncremental(fixture.root, { cache: "disk", threads: 1 });
        clearMemoryCache();
        closeDiskCacheDatabase(fixture.root);
        const reopened = await buildProjectIndex(fixture.root, { cache: "disk", threads: 1 });
        const expected = await describeIndex(cold);
        expect(await describeIndex(warm)).toEqual(expected);
        expect(await describeIndex(reopened)).toEqual(expected);
      };
      try {
        await check();
        await fsp.writeFile(file, `${CSHARP_BINDER_SOURCE}// edit\n`);
        await check();
        await fsp.rename(original, renamed);
        file = renamed;
        await check();
        await fsp.rename(renamed, original);
        file = original;
        await check();
        await fsp.rm(file);
        deleted = true;
        await check();
        await fsp.writeFile(file, CSHARP_BINDER_SOURCE);
        deleted = false;
        await check();
      } finally {
        clearMemoryCache();
        closeDiskCacheDatabase(fixture.root);
      }
    });
  });
});
