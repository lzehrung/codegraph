import { describe, expect, it } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import {
  buildProjectIndex,
  buildSymbolGraphDetailed,
  findReferences,
  symbolId,
  type ProjectIndex,
} from "../src/index.js";
import { closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { eachIndexMode, placeOf, withBatch3Fixture, type Batch3Fixture } from "./helpers/csharp-java-batch3-fixture.js";
import {
  detailedEdges,
  probeAnswers,
  siteOf,
  snapshotOf,
  type ProbedAnswers,
  type Site,
} from "./helpers/warm-builds.js";

import { byEngine } from "./helpers/engine.js";
/** A file deeper than the syntax projection depth limit has no syntax tree, as one over the node limit has none. */
const NESTED = `${"(".repeat(700)}1${")".repeat(700)}`;
const MODULE = "go.mod";
const SKIPPED = "p/generated.go";

const site = (file: string, line: number, token: string, occurrence?: number): Site => ({
  file,
  line,
  token,
  ...(occurrence ? { occurrence } : {}),
});

async function answers(
  fixture: Batch3Fixture,
  index: ProjectIndex,
  uses: Site[],
  declarations: Site[],
  rename = true,
): Promise<ProbedAnswers & { callTargets: string[] }> {
  const snapshot = await snapshotOf(fixture.root, index);
  const probed = await probeAnswers(fixture.root, snapshot, { uses, declarations, rename, newName: "Renamed" });
  return { ...probed, callTargets: detailedEdges(fixture.root, snapshot.symbolGraph, "calls") };
}

describe("Go method renames beside an unreadable package file", () => {
  const targets = "p/targets.go";
  const uses = "p/uses.go";
  const sources = {
    [MODULE]: "module example.com/renames\n\ngo 1.22\n",
    "p/types.go": "package p\ntype Widget struct{}\n",
    [targets]: "package p\nfunc (*Widget) Run() int { return 1 }\ntype Reader interface{ Read() int }\n",
    [uses]:
      "package p\nfunc UseWidget(w *Widget) int { return w.Run() }\nfunc UseReader(r Reader) int { return r.Read() }\n",
    // Neither method name occurs in this file. Its Bloom filter cannot rule out an unreadable declaration.
    [SKIPPED]: `package p\nvar Generated = ${NESTED}\n`,
  };

  it.each([true, false])(
    "keeps concrete and interface method renames unsafe (Bloom filters: %s)",
    async (useBloomFilters) => {
      await withBatch3Fixture("cg-go-rename-skipped-", sources, async ({ root, files }) => {
        const options = { useBloomFilters, threads: 1, logLevel: "silent" } as const;
        const check = async (index: ProjectIndex): Promise<void> => {
          const snapshot = await snapshotOf(root, index);
          for (const [line, token] of [
            [2, "Run"],
            [3, "Read"],
          ] as const) {
            const declaration = placeOf(sources, { file: targets, line, token });
            const use = placeOf(sources, { file: uses, line, token });
            const refs = await findReferences(index, { file: files[targets]!, ...declaration });
            expect(refs.status, token).toBe("ok");
            if (refs.status !== "ok") continue;
            expect(refs.referenceCoverage).toMatchObject({
              state: "partial",
              reasons: expect.arrayContaining(["parser_degraded"]),
              affectedFiles: expect.arrayContaining([files[SKIPPED]]),
            });
            expect(refs.references.map((ref) => siteOf(root, ref.file, ref.range)).sort()).toEqual([
              `${targets}:${line}:${declaration.column}`,
              `${uses}:${line}:${use.column}`,
            ]);
            const preview = await previewRenameInSnapshot(snapshot, {
              root,
              handle: symbolId(refs.definition),
              newName: "Renamed",
            });
            expect(preview.safe, token).toBe(false);
            expect(preview.unsafeSites).toContainEqual(
              byEngine(
                "a Go package file known only by its words",
                expect.objectContaining({
                  reason: "ambiguous_target",
                  provenance: expect.objectContaining({ reason: expect.stringContaining("Go interface satisfaction") }),
                }),
                expect.objectContaining({ reason: "unresolved_reference", uncheckedFiles: [SKIPPED] }),
              ),
            );
          }
        };

        const diskOptions = { ...options, cache: "disk" } as const;
        try {
          await check(await buildProjectIndex(root, { ...options, cache: "memory" }));
          await check(await buildProjectIndex(root, diskOptions));
          closeDiskCacheDatabase(root, diskOptions);
          await check(await buildProjectIndex(root, diskOptions));
        } finally {
          closeDiskCacheDatabase(root, diskOptions);
        }
      });
    },
  );
});

describe("Go direct members are never locals of a method body", () => {
  const sources = {
    [MODULE]: "module example.com/locals\n\ngo 1.22\n",
    "p/types.go": "package p\ntype Leaf struct{}\ntype Mid struct{ *Leaf }\ntype Outer struct{ Mid }\n",
    "p/methods.go": [
      "package p",
      "func (*Leaf) ready() int { return 1 }",
      "func (*Outer) Prepare() int {",
      "\tready := func() int { return 2 }",
      "\treturn ready()",
      "}",
      "",
    ].join("\n"),
    "p/use.go":
      "package p\nfunc Use(w *Outer) int { return w.ready() }\nfunc InnerUse(w *Leaf) int { return w.ready() }\n",
  };
  const outerUse = site("p/use.go", 2, "ready");
  const leafUse = site("p/use.go", 3, "ready");
  const leafReady = "p/methods.go:2:14";

  it("does not return the local as a member while an unreadable file may hide the promoted method", async () => {
    const hiding = { ...sources, [SKIPPED]: `package p\nfunc (*Outer) ready() int { return ${NESTED} }\n` };
    await withBatch3Fixture("cg-go-local-member-skipped-", hiding, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const { gotos } = await answers(fixture, index, [outerUse, leafUse], [], false);
        // `Prepare`'s local `ready` (4:2) is not a method of Outer; the promoted Leaf.ready is unproven.
        expect(gotos).toEqual([byEngine("a likely definition", "not_found", leafReady), leafReady]);
      }),
    );
  });

  it("returns the method of the outer type, not the local, when the method is readable", async () => {
    const declared = { ...sources, "p/outer.go": "package p\nfunc (*Outer) ready() int { return 3 }\n" };
    const outerReady = "p/outer.go:2:15";
    await withBatch3Fixture("cg-go-local-member-readable-", declared, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        expect((await answers(fixture, index, [outerUse, leafUse], [], false)).gotos).toEqual([outerReady, leafReady]);
      }),
    );
    // A direct method in a readable file stays proven beside a file that cannot be read.
    const skipped = { ...declared, [SKIPPED]: `package p\nvar Generated = ${NESTED}\n` };
    await withBatch3Fixture("cg-go-local-member-direct-", skipped, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        expect((await answers(fixture, index, [outerUse, leafUse], [], false)).gotos).toEqual([outerReady, leafReady]);
      }),
    );
  });
});

describe("Go promoted field beside an unreadable method of the outer type", () => {
  const sources = {
    [MODULE]: "module example.com/fields\n\ngo 1.22\n",
    "p/types.go": [
      "package p",
      "type Inner struct {",
      "\tName string",
      "}",
      "type Outer struct {",
      "\tInner",
      "\tExtra int",
      "}",
      "func Read() {",
      "\to := Outer{}",
      "\t_ = o.Name",
      "\ti := Inner{}",
      "\t_ = i.Name",
      "\t_ = o.Extra",
      "}",
      "",
    ].join("\n"),
    "r/decoy.go": "package r\ntype Outer struct{ Name string }\nfunc ReadDecoy(o *Outer) { _ = o.Name }\n",
  };
  const promoted = site("p/types.go", 11, "Name");
  const direct = site("p/types.go", 13, "Name");
  const extra = site("p/types.go", 14, "Extra");
  const decoyUse = site("r/decoy.go", 3, "Name");
  const field = site("p/types.go", 3, "Name");
  const decoyField = site("r/decoy.go", 2, "Name");
  const uses = [promoted, direct, extra, decoyUse];

  it("does not bind the promoted field while the method that may hide it is unreadable", async () => {
    const skipped = {
      ...sources,
      [SKIPPED]: `package p\nfunc (o *Outer) Name() string { _ = ${NESTED}; return "" }\n`,
    };
    await withBatch3Fixture("cg-go-promoted-field-skipped-", skipped, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const result = await answers(fixture, index, uses, [field, decoyField]);
        const likely = byEngine("a likely definition", "not_found", "p/types.go:3:2");
        expect(result.gotos).toEqual([likely, "p/types.go:3:2", "p/types.go:7:2", "r/decoy.go:2:20"]);
        expect(result.references[0]).toEqual({
          coverage: "partial",
          sites: ["p/types.go:13:8", "p/types.go:3:2"],
          ...byEngine(
            "a Go package file known only by its words",
            {},
            { unaccountedOccurrence: "p/generated.go:2:17" },
          ),
        });
        expect(result.references[1]).toEqual({
          coverage: "partial",
          sites: ["r/decoy.go:2:20", "r/decoy.go:3:34"],
          ...byEngine(
            "a Go package file known only by its words",
            {},
            { unaccountedOccurrence: "p/generated.go:2:17" },
          ),
        });
        // The rename leaves the unproven `o.Name` (11:8) alone and stays unsafe.
        expect(result.renames).toEqual([
          { safe: false, sites: ["p/types.go:13:8", "p/types.go:3:2"] },
          { safe: false, sites: ["r/decoy.go:2:20", "r/decoy.go:3:34"] },
        ]);
      }),
    );
  });

  it("binds the promoted field when every file is readable, and the method when it hides the field", async () => {
    await withBatch3Fixture("cg-go-promoted-field-readable-", sources, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const result = await answers(fixture, index, uses, [field]);
        expect(result.gotos).toEqual(["p/types.go:3:2", "p/types.go:3:2", "p/types.go:7:2", "r/decoy.go:2:20"]);
        expect(result.references[0]).toEqual({
          coverage: "complete",
          sites: ["p/types.go:11:8", "p/types.go:13:8", "p/types.go:3:2"],
        });
        expect(result.renames).toEqual([
          { safe: true, sites: ["p/types.go:11:8", "p/types.go:13:8", "p/types.go:3:2"] },
        ]);
      }),
    );
    const hidden = { ...sources, [SKIPPED]: 'package p\nfunc (o *Outer) Name() string { return "" }\n' };
    await withBatch3Fixture("cg-go-promoted-field-hidden-", hidden, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const result = await answers(fixture, index, [promoted, direct], [field]);
        expect(result.gotos).toEqual(["p/generated.go:2:17", "p/types.go:3:2"]);
        expect(result.references[0]).toMatchObject({ sites: expect.not.arrayContaining(["p/types.go:11:8"]) });
      }),
    );
  });
});

describe("Go promoted method through two embedding levels beside an unreadable file", () => {
  const sources = {
    [MODULE]: "module example.com/levels\n\ngo 1.22\n",
    "p/types.go": "package p\ntype Core struct{}\ntype Mid struct{ *Core }\ntype Widget struct{ Mid }\n",
    "p/methods.go": "package p\nfunc (c *Core) Run() int { return 1 }\nfunc (w *Widget) Direct() int { return 2 }\n",
    "p/use.go":
      "package p\nfunc CallWidget(w *Widget) int { return w.Run() + w.Direct() }\nfunc CallCore(c *Core) int { return c.Run() }\n",
    "r/decoy.go":
      "package r\ntype Widget struct{}\nfunc (w *Widget) Run() int { return 3 }\nfunc CallDecoy(w *Widget) int { return w.Run() }\n",
  };
  const promoted = site("p/use.go", 2, "Run");
  const direct = site("p/use.go", 2, "Direct");
  const onCore = site("p/use.go", 3, "Run");
  const decoyUse = site("r/decoy.go", 4, "Run");
  const coreRun = site("p/methods.go", 2, "Run");
  const decoyRun = site("r/decoy.go", 3, "Run");
  const uses = [promoted, direct, onCore, decoyUse];
  const coreRunAt = "p/methods.go:2:16";
  const directAt = "p/methods.go:3:18";

  it("does not return the promoted method when the unreadable file is in the receiver's package", async () => {
    const skipped = { ...sources, [SKIPPED]: `package p\nfunc (w *Widget) Run() int { return ${NESTED} }\n` };
    await withBatch3Fixture("cg-go-levels-same-package-", skipped, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const result = await answers(fixture, index, uses, [coreRun, decoyRun]);
        const likely = byEngine("a likely definition", "not_found", coreRunAt);
        expect(result.gotos).toEqual([likely, directAt, coreRunAt, "r/decoy.go:3:18"]);
        const doubt = byEngine(
          "a Go package file known only by its words",
          {},
          { unaccountedOccurrence: "p/generated.go:2:18" },
        );
        expect(result.references[0]).toEqual({ coverage: "partial", sites: [coreRunAt, "p/use.go:3:39"], ...doubt });
        expect(result.references[1]).toEqual({
          coverage: "partial",
          sites: ["r/decoy.go:3:18", "r/decoy.go:4:42"],
          ...doubt,
        });
        expect(result.renames[0]).toEqual({ safe: false, sites: [coreRunAt, "p/use.go:3:39"] });
        // The detailed graph keeps the edge to `Direct` and never links the decoy package's `Run`.
        expect(result.callTargets).toContainEqual(
          expect.stringContaining("p/use.go:CallWidget -> p/methods.go:Direct @p/use.go:2:"),
        );
        expect(result.callTargets).toContain("p/use.go:CallCore -> p/methods.go:Run @p/use.go:3:39");
        expect(result.callTargets).not.toContain("p/use.go:CallWidget -> p/methods.go:Run @p/use.go:2:43");
        expect(result.callTargets.filter((edge) => edge.includes("r/decoy.go:Run -"))).toEqual([]);
        expect(result.callTargets).not.toContainEqual(expect.stringContaining("CallWidget -> r/decoy.go"));
        const files = new Set(Object.values(fixture.files));
        files.delete(fixture.files[SKIPPED]!);
        const scoped = await buildSymbolGraphDetailed(index, { files, logLevel: "silent" });
        expect(detailedEdges(fixture.root, scoped, "calls")).toEqual(result.callTargets);
      }),
    );
  });

  it("keeps the promoted method when only another package has an unreadable file", async () => {
    const skipped = { ...sources, "r/generated.go": `package r\nvar Generated = ${NESTED}\n` };
    await withBatch3Fixture("cg-go-levels-other-package-", skipped, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const result = await answers(fixture, index, uses, [coreRun]);
        expect(result.gotos).toEqual([coreRunAt, directAt, coreRunAt, "r/decoy.go:3:18"]);
        expect(result.references[0]).toEqual({
          coverage: "partial",
          sites: [coreRunAt, "p/use.go:2:43", "p/use.go:3:39"],
        });
        expect(result.callTargets).toContain("p/use.go:CallWidget -> p/methods.go:Run @p/use.go:2:43");
      }),
    );
  });

  it("returns the promoted method, with a call edge and complete references, when every file is readable", async () => {
    await withBatch3Fixture("cg-go-levels-readable-", sources, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const result = await answers(fixture, index, uses, [coreRun]);
        expect(result.gotos).toEqual([coreRunAt, directAt, coreRunAt, "r/decoy.go:3:18"]);
        expect(result.references[0]).toMatchObject({ coverage: "complete" });
        expect(result.callTargets).toContainEqual(
          expect.stringContaining("p/use.go:CallWidget -> p/methods.go:Run @p/use.go:2:"),
        );
        expect(result.callTargets).not.toContainEqual(expect.stringContaining("CallWidget -> r/decoy.go:Run"));
      }),
    );
    const hider = { ...sources, [SKIPPED]: "package p\nfunc (w *Widget) Run() int { return 4 }\n" };
    await withBatch3Fixture("cg-go-levels-hider-", hider, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const result = await answers(fixture, index, [promoted], [coreRun]);
        expect(result.gotos).toEqual(["p/generated.go:2:18"]);
        expect(result.references[0]).toMatchObject({ sites: expect.not.arrayContaining(["p/use.go:2:43"]) });
      }),
    );
  });
});

describe("Go receiver of another package beside an unreadable file", () => {
  const sources = {
    [MODULE]: "module example.com/qualified\n\ngo 1.22\n",
    "p/types.go": "package p\ntype Widget struct{}\n",
    "p/methods.go": "package p\nfunc (w *Widget) Run() int { return 1 }\nfunc Helper() int { return 2 }\n",
    "q/use.go": [
      "package q",
      'import p "example.com/qualified/p"',
      "func ValueParam(w p.Widget) int { return w.Run() }",
      "func LocalLiteral() int { w := p.Widget{}; return w.Run() }",
      "func PackageFunction() int { return p.Helper() }",
      "",
    ].join("\n"),
    "r/decoy.go":
      "package r\ntype Widget struct{}\nfunc (w *Widget) Run() int { return 3 }\nfunc CallDecoy(w *Widget) int { return w.Run() }\n",
  };
  const valueParam = site("q/use.go", 3, "Run");
  const literal = site("q/use.go", 4, "Run");
  const run = site("p/methods.go", 2, "Run");
  const decoyRun = site("r/decoy.go", 3, "Run");
  const runAt = "p/methods.go:2:18";

  it("resolves a method of the imported type through the readable files, partial and not renamable", async () => {
    const skipped = { ...sources, [SKIPPED]: `package p\nvar Generated = ${NESTED}\n` };
    await withBatch3Fixture("cg-go-qualified-skipped-", skipped, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const result = await answers(fixture, index, [valueParam, literal], [run, decoyRun]);
        expect(result.gotos).toEqual([runAt, runAt]);
        const sites = [runAt, "q/use.go:3:44", "q/use.go:4:53"];
        expect(result.references[0]).toEqual({ coverage: "partial", sites });
        expect(result.references[1]).toEqual({ coverage: "partial", sites: ["r/decoy.go:3:18", "r/decoy.go:4:42"] });
        expect(result.renames[0]).toEqual({ safe: false, sites });
        const edges = result.callTargets;
        expect(edges).toContainEqual(expect.stringContaining("q/use.go:ValueParam -> p/methods.go:Run @q/use.go:3:"));
        expect(edges).toContainEqual(expect.stringContaining("q/use.go:LocalLiteral -> p/methods.go:Run @q/use.go:4:"));
        expect(edges.filter((edge) => edge.startsWith("q/use.go:") && edge.includes("r/decoy.go"))).toEqual([]);
      }),
    );
  });
});
