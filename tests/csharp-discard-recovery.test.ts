import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatAgentSymbolHandle } from "../src/agent/handles.js";
import { previewRenameWithSession } from "../src/agent/rename-preview.js";
import { createAgentSession } from "../src/agent/session.js";
import { buildSymbolGraphDetailed, findReferences, goToDefinition, type ProjectIndex } from "../src/index.js";
import { eachIndexMode, withBatch3Fixture, type Batch3Fixture } from "./helpers/csharp-java-batch3-fixture.js";
import { expectReferenceDoubt, expectRenameDoubt } from "./helpers/coverage-witness.js";

type Position = readonly [line: number, column: number];
const key = ([line, column]: Position): string => `${line}:${column}`;

async function expectDefinition(index: ProjectIndex, file: string, use: Position, definition: Position): Promise<void> {
  const result = await goToDefinition(index, { file, line: use[0], column: use[1] });
  expect(result.status, key(use)).toBe("ok");
  if (result.status === "ok") {
    expect([result.definition.range.start.line, result.definition.range.start.column], key(use)).toEqual(definition);
  }
}

async function expectReferenceSites(
  index: ProjectIndex,
  file: string,
  definition: Position,
  sites: readonly Position[],
  coverage: "complete" | "partial" | Position,
): Promise<void> {
  const result = await findReferences(index, { file, line: definition[0], column: definition[1] });
  expect(result.status).toBe("ok");
  if (result.status !== "ok") return;
  if (typeof coverage === "string") expect(result.referenceCoverage.state).toBe(coverage);
  else expectReferenceDoubt(result.referenceCoverage, path.dirname(file), `${path.basename(file)}:${key(coverage)}`);
  expect(result.references.map((ref) => `${ref.range.start.line}:${ref.range.start.column}`).sort()).toEqual(
    sites.map(key).sort(),
  );
}

async function expectRename(
  fixture: Batch3Fixture,
  filename: string,
  name: string,
  definition: Position,
  sites: readonly Position[],
  safe: boolean | Position,
): Promise<void> {
  const session = createAgentSession({
    root: fixture.root,
    buildOptions: { cache: "off", threads: 1 },
    freshness: { policy: "check" },
  });
  try {
    const handle = formatAgentSymbolHandle({ file: filename, name, line: definition[0], column: definition[1] });
    const preview = await previewRenameWithSession(session, { root: fixture.root, handle, newName: "Renamed" });
    if (typeof safe === "boolean") expect(preview.safe).toBe(safe);
    else expectRenameDoubt(preview, `${filename}:${key(safe)}`);
    expect(preview.edits.map((edit) => `${edit.range.start.line}:${edit.range.start.column}`).sort()).toEqual(
      sites.map(key).sort(),
    );
  } finally {
    session.invalidate();
  }
}

describe("C# discards and recovered names", () => {
  it("keeps recursive-pattern discards separate from an escaped designation", async () => {
    const filename = "Probe.cs";
    const source = `public class Probe {
 public int _ = 7;
 public int F(object x) { if (x is {} _) return _; return _; }
 public int G(object x) => x is Probe {} _ ? _ : this._;
 public int H(object x) { switch (x) { case Probe {} _: return _; default: return _; } }
 public int I(object x) => x switch { Probe {} _ => _, _ => _ };
 public int J(object x) => x is { } @_ ? @_ .GetHashCode() : this._;
}
`;
    const sites: Position[] = [
      [2, 13],
      [3, 49],
      [3, 59],
      [4, 46],
      [4, 55],
      [5, 64],
      [5, 83],
      [6, 53],
      [6, 61],
      [7, 67],
    ];
    await withBatch3Fixture("cg-csharp-recursive-discard-", { [filename]: source }, async (fixture) => {
      const file = fixture.files[filename]!;
      await eachIndexMode(fixture, async (index) => {
        for (const use of sites.slice(1)) await expectDefinition(index, file, use, sites[0]!);
        await expectDefinition(index, file, [7, 42], [7, 37]);
        await expectReferenceSites(index, file, sites[0]!, sites, "complete");
        const graph = await buildSymbolGraphDetailed(index);
        expect([...graph.nodes.values()].filter((node) => node.name === "_")).toHaveLength(1);
      });
      await expectRename(fixture, filename, "_", sites[0]!, sites, true);
    });
  });

  it.each([
    {
      name: "parsed",
      query: "from value in values let x = value + 1 select x",
      coverage: "complete",
      safe: true,
    },
  ] as const)("retains the outer field after a $name let query", async ({ name, query, coverage, safe }) => {
    const filename = "Probe.cs";
    const source = `using System.Linq;
public class Probe {
 public int x = 7;
 public int Query(int[] values) {
  var q = ${query};
  return q.Sum() + x;
 }
}
`;
    const sites: Position[] = [
      [3, 13],
      [6, 20],
    ];
    await withBatch3Fixture("cg-csharp-query-let-field-", { [filename]: source }, async (fixture) => {
      const file = fixture.files[filename]!;
      await eachIndexMode(fixture, async (index) => {
        await expectDefinition(index, file, sites[1]!, sites[0]!);
        await expectReferenceSites(index, file, sites[0]!, sites, coverage);
        if (name === "parsed") await expectDefinition(index, file, [5, 57], [5, 36]);
      });
      await expectRename(fixture, filename, "x", sites[0]!, sites, safe);
    });
  });
});
