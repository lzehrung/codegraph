import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSession, type AgentProjectSnapshot } from "../src/agent/session.js";
import { buildProjectIndex, findReferences, goToDefinition } from "../src/index.js";
import { defNodeId } from "../src/graphs/symbol-graph.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import * as parsedCache from "../src/indexer/parsed-cache.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { byEngine, useTypeScriptEngine } from "./helpers/engine.js";
import { coldSnapshot, requestAt, siteOf, writeFiles, type Site } from "./helpers/warm-builds.js";

const temps = createTempRootRegistry();
afterEach(() => temps.cleanup());

const GO_FILES = {
  "go.mod": "module example.test/returns\n\ngo 1.23\n",
  "model/model.go": [
    "package model",
    "type Good struct{}",
    "func (*Good) Hit() {}",
    "type Other struct{}",
    "func (*Other) Hit() {}",
    "type View interface { Seen() }",
    "func (*Good) Seen() {}",
    "type Provider interface { Make() *Good }",
    "type Maker struct{}",
    "func (Maker) Make() *Other { return nil }",
    "",
  ].join("\n"),
  "factory/factory.go": [
    "package factory",
    'import "example.test/returns/model"',
    "func Build() *model.Good { return nil }",
    "func BuildAgain() *model.Good { return nil }",
    "func Pair() (a *model.Other, b, c *model.Good) { return }",
    "func Generic[T any](a T) T { return a }",
    "func AsView() model.View { return (*model.Good)(nil) }",
    "",
  ].join("\n"),
  "assigned/use.go": [
    "package assigned",
    'import "example.test/returns/factory"',
    'import "example.test/returns/model"',
    "func run(source func() *model.Good, provider model.Provider) {",
    "  var x *model.Good",
    "  x = factory.Build()",
    "  x.Hit()",
    "  x = source()",
    "  x.Hit()",
    "  made := provider.Make()",
    "  made.Hit()",
    "  untyped := source()",
    "  untyped.Hit()",
    "}",
    "",
  ].join("\n"),
  "use/use.go": [
    "package use",
    'import "example.test/returns/factory"',
    'import "example.test/returns/model"',
    "func run() {",
    "  x := factory.Build()",
    "  x.Hit()",
    "  x = factory.Build()",
    "  x.Hit()",
    "  x = factory.BuildAgain()",
    "  x.Hit()",
    "  var v = factory.Build()",
    "  v.Hit()",
    "  _, p, q := factory.Pair()",
    "  p.Hit()",
    "  q.Hit()",
    "  var first, _, third = factory.Pair()",
    "  first.Hit()",
    "  third.Hit()",
    "  wrong, _ := factory.Pair()",
    "  wrong.Hit()",
    "  alias := factory.Build",
    "  fromValue := alias()",
    "  fromValue.Hit()",
    "  { v := alias(); v.Hit() }",
    "  generic := factory.Generic(factory.Build())",
    "  generic.Hit()",
    "  face := factory.AsView()",
    "  face.Seen()",
    "  face.Hit()",
    "  factory.Build().Hit()",
    "  var _, mixed = &model.Other{}, factory.Build()",
    "  mixed.Hit()",
    "  var _, literal = &model.Good{}, &model.Other{}",
    "  literal.Hit()",
    "}",
    "",
  ].join("\n"),
};

const TS_FILES = {
  "model.ts": [
    "export class Good { hit() {} seen() {} }",
    "export class Other { hit() {} }",
    "export interface View { seen(): void }",
    "",
  ].join("\n"),
  "factory.ts": [
    'import * as model from "./model";',
    'import { Good, Other, View } from "./model";',
    "export function make(): model.Good { return new Good(); }",
    "export const arrow = (): Good => new Good();",
    "export class Factory { make(): Good { return new Good(); } }",
    "export function inferred() { return new Good(); }",
    "export function generic<Good>(x: Good): Good { return x; }",
    "export function optional(): Good | undefined { return undefined; }",
    "export function composite(): Good & Other { return new Good(); }",
    "export function iface(): View { return new Good(); }",
    "export function ambiguous(x: string): Good;",
    "export function ambiguous(x: number): Other;",
    "export function ambiguous(x: string | number): Good | Other { return new Good(); }",
    "",
  ].join("\n"),
  "use.tsx": [
    'import { make, arrow, Factory, inferred, generic, optional, composite, iface, ambiguous } from "./factory";',
    "class Good { hit() {} }",
    "export function Run(factory: Factory, opaque: { make: () => Good }) {",
    "  const x = make(); x.hit();",
    "  const a = arrow(); a.hit();",
    "  const m = factory.make(); m.hit();",
    "  const i = inferred(); i.hit();",
    "  const j = generic(make()); j.hit();",
    "  const u = optional(); u?.hit();",
    "  const o = composite(); o.hit();",
    "  const v = iface(); v.seen(); v.hit();",
    "  const alias = make; const fromValue = alias(); fromValue.hit();",
    "  { const x = alias(); x.hit(); }",
    "  let changed = make(); changed = alias(); changed.hit();",
    "  const unresolved = opaque.make(); unresolved.hit();",
    "  const invalid = missing(); invalid.hit();",
    "  const both = ambiguous(1); both.hit();",
    "  make().hit();",
    "  return <div />;",
    "}",
    "",
  ].join("\n"),
};

type CallCase = { site: Site; target?: Site | undefined; alternate?: Site };
type ReferenceCase = { target: Site; coverage?: "complete" | "partial" | undefined };

async function actualAnswers(
  root: string,
  snapshot: AgentProjectSnapshot,
  cases: readonly CallCase[],
  references: readonly ReferenceCase[],
) {
  const usePositions = await Promise.all(cases.map(({ site }) => requestAt(root, site)));
  const targetSites = new Map(references.map(({ target, coverage }) => [target, coverage]));
  for (const { target, alternate } of cases) {
    if (target && !targetSites.has(target)) targetSites.set(target, undefined);
    if (alternate && !targetSites.has(alternate)) targetSites.set(alternate, undefined);
  }
  const expectedReferences = new Map<string, string[]>();
  const where = (request: { file: string; line: number; column: number }) =>
    siteOf(root, request.file, { start: request, end: request });
  for (const target of targetSites.keys()) expectedReferences.set(where(await requestAt(root, target)), []);
  const expected = await Promise.all(
    cases.map(async ({ target, alternate }, i) => {
      if (!target) return "not_found";
      const declaration = where(await requestAt(root, target));
      expectedReferences.get(declaration)!.push(where(usePositions[i]!));
      if (alternate) expectedReferences.get(where(await requestAt(root, alternate)))!.push(where(usePositions[i]!));
      return declaration;
    }),
  );

  const { index, symbolGraph } = snapshot;
  const definitions = await Promise.all(usePositions.map((position) => goToDefinition(index, position)));
  const locations = definitions.map((result) =>
    result.status === "ok" ? siteOf(root, result.definition.file, result.definition.range) : result.status,
  );
  expect(locations).toEqual(expected);

  const wantedSites = new Set(usePositions.map(where));
  const coverages = [];
  for (const [target, coverage] of targetSites) {
    const request = await requestAt(root, target);
    const result = await findReferences(index, request);
    if (result.status !== "ok") throw new Error(`No references result for ${where(request)}`);
    const uses = result.references.map((ref) => siteOf(root, ref.file, ref.range));
    expect(uses.filter((site) => wantedSites.has(site)).sort()).toEqual(expectedReferences.get(where(request))!.sort());
    if (coverage) expect(result.referenceCoverage.state, where(request)).toBe(coverage);
    coverages.push(result.referenceCoverage.state);
  }

  const graphTargets = new Map<string, string[]>();
  for (const edge of symbolGraph.edges) {
    if (edge.label !== "calls" || !edge.site) continue;
    const site = siteOf(root, edge.site.file, edge.site.range);
    if (!wantedSites.has(site)) continue;
    const caller = symbolGraph.nodes.get(edge.from)!;
    expect(caller.file).toBe(edge.site.file);
    expect(caller.name).toMatch(/^(run|Run)$/u);
    const targets = graphTargets.get(site);
    if (targets) targets.push(edge.to);
    else graphTargets.set(site, [edge.to]);
  }
  const calls = await Promise.all(
    cases.map(async ({ alternate }, i) => {
      const result = definitions[i]!;
      const ids = result.status === "ok" ? [defNodeId(result.definition)] : [];
      if (alternate) {
        const other = await goToDefinition(index, await requestAt(root, alternate));
        if (other.status !== "ok") throw new Error(other.reason);
        ids.push(defNodeId(other.definition));
      }
      return ids.sort();
    }),
  );
  expect(usePositions.map((position) => graphTargets.get(where(position))?.sort() ?? [])).toEqual(calls);
  return { locations, coverages, graphTargets };
}

const goGood = { file: "model/model.go", line: 3, token: "Hit" };
const goOther = { file: "model/model.go", line: 5, token: "Hit" };
const goView = { file: "model/model.go", line: 6, token: "Seen" };
const tsGood = { file: "model.ts", line: 1, token: "hit" };
const tsOther = { file: "model.ts", line: 2, token: "hit" };
const tsView = { file: "model.ts", line: 3, token: "seen" };
const goUse = (line: number, token = "Hit"): Site => ({ file: "use/use.go", line, token });
const tsUse = (line: number, token = "hit"): Site => ({ file: "use.tsx", line, token });
const provenGo = (target: Site) => byEngine("a Go method or field reached through a known value", undefined, target);

describe("receivers from written call results", () => {
  it("selects the Go result slot and keeps shadowed, ambiguous, and indirect bindings out", async () => {
    const root = await temps.create("declared-return-go-");
    await writeFiles(root, GO_FILES);
    const cases = [
      ...[6, 8, 12, 14, 15, 18, 32].map((line) => ({ site: goUse(line), target: goGood })),
      ...[17, 34].map((line) => ({ site: goUse(line), target: goOther })),
      { site: goUse(28, "Seen"), target: goView },
      { site: { ...goUse(7), file: "assigned/use.go" }, target: goGood },
      { site: { ...goUse(9), file: "assigned/use.go" }, target: goGood },
      { site: { ...goUse(11), file: "assigned/use.go" }, target: goGood },
      { site: { ...goUse(13), file: "assigned/use.go" }, target: provenGo(goGood) },
      ...[10, 23, 24, 30].map((line) => ({ site: goUse(line), target: provenGo(goGood) })),
      ...[20, 26, 29].map((line) => ({ site: goUse(line) })),
    ];
    await actualAnswers(root, await coldSnapshot(root), cases, [
      { target: goGood, coverage: "partial" },
      { target: goOther, coverage: "partial" },
      {
        target: goView,
        coverage: byEngine("a Go method or field reached through a known value", "partial", "complete"),
      },
      { target: { ...goView, line: 7 }, coverage: "complete" },
    ]);
  });

  it("keeps written receiver types and call results with their own Go bindings", async () => {
    const root = await temps.create("go-written-or-result-");
    const file = "priority/priority.go";
    await writeFiles(root, {
      "go.mod": GO_FILES["go.mod"],
      "model/model.go": GO_FILES["model/model.go"],
      "factory/factory.go": GO_FILES["factory/factory.go"],
      [file]: [
        "package priority",
        'import "example.test/returns/factory"',
        'import "example.test/returns/model"',
        "func run(other *model.Other) {",
        "  { item := factory.Build(); item.Hit() }",
        "  var item *Local = Build()",
        "  item.Hit()",
        "  { item := other; item.Hit() }",
        "  var view model.View = factory.Build()",
        "  view.Seen()",
        "}",
        "type Local struct{}",
        "func (*Local) Hit() {}",
        "func Build() *Local { return nil }",
        "",
      ].join("\n"),
    });
    await actualAnswers(
      root,
      await coldSnapshot(root),
      [
        { site: { file, line: 5, token: "Hit" }, target: goGood },
        { site: { file, line: 7, token: "Hit" }, target: { file, line: 13, token: "Hit" } },
        { site: { file, line: 8, token: "Hit" }, target: provenGo(goOther) },
        { site: { file, line: 10, token: "Seen" }, target: goView },
      ],
      [{ target: goOther }],
    );
  });

  it("accepts a written type pair when the returned Go type and its method are tagged alternatives", async () => {
    const root = await temps.create("declared-return-go-variants-");
    const original = "package use\ntype Result struct{}\nfunc (*Result) Hit() {}\nfunc Make() *Result { return nil }\n";
    await writeFiles(root, {
      "go.mod": GO_FILES["go.mod"],
      "use/use.go": "package use\nfunc run() {\n  item := Make()\n  item.Hit()\n}\n",
      "use/impl_linux.go": `//go:build linux\n\n${original}`,
      "use/impl_other.go": `//go:build !linux\n\n${original}`,
    });
    const snapshot = await coldSnapshot(root);
    const target = { file: "use/impl_linux.go", line: 5, token: "Hit" };
    const call = goUse(4);
    const alternate = { ...target, file: "use/impl_other.go" };
    const callCase = { site: call, target };
    await actualAnswers(
      root,
      snapshot,
      [byEngine<CallCase>("a Go name selected under different build conditions", callCase, { ...callCase, alternate })],
      [],
    );
    const refs = await findReferences(snapshot.index, await requestAt(root, alternate));
    if (refs.status !== "ok") throw new Error("Expected references to the alternate method");
    const position = await requestAt(root, call);
    expect(refs.references.map((ref) => siteOf(root, ref.file, ref.range))).toContain(
      siteOf(root, position.file, { start: position, end: position }),
    );
  });

  it("reads package peer syntax once for different members of the same written Go result type", async () => {
    useTypeScriptEngine("query syntax cache");
    const root = await temps.create("declared-return-go-member-table-");
    await writeFiles(root, {
      "go.mod": GO_FILES["go.mod"],
      "model/model.go": GO_FILES["model/model.go"],
      "model/peer.go": "package model\nconst Spare = 0\n",
      "factory/factory.go": GO_FILES["factory/factory.go"],
      "use/use.go": [
        "package use",
        'import "example.test/returns/factory"',
        "func run() {",
        "  r := factory.Build()",
        "  r.Hit()",
        "  r.Seen()",
        "}",
        "",
      ].join("\n"),
    });
    const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
    const load = vi.spyOn(parsedCache, "tryEnsureParsedContextForIndex");
    try {
      for (const [site, target] of [
        [goUse(5), goGood],
        [goUse(6, "Seen"), { ...goView, line: 7 }],
      ] as const) {
        const result = await goToDefinition(index, await requestAt(root, site));
        if (result.status !== "ok") throw new Error(`No definition for ${site.token}`);
        const expected = await requestAt(root, target);
        expect(siteOf(root, result.definition.file, result.definition.range)).toBe(
          siteOf(root, expected.file, { start: expected, end: expected }),
        );
      }
      expect(load.mock.calls.filter(([, file]) => path.basename(file) === "peer.go")).toHaveLength(1);
    } finally {
      load.mockRestore();
    }
  });

  it("proves receiver results across TS and TSX without guessing which overload was called", async () => {
    const root = await temps.create("declared-return-tsx-");
    await writeFiles(root, TS_FILES);
    const proven = byEngine("a TypeScript member reached through a known value", undefined, tsGood);
    const cases = [
      ...[4, 5, 6].map((line) => ({ site: tsUse(line), target: tsGood })),
      { site: tsUse(11, "seen"), target: tsView },
      ...[9, 12, 13, 14, 18].map((line) => ({ site: tsUse(line), target: proven })),
      {
        site: tsUse(10),
        target: proven,
        ...byEngine("a TypeScript member reached through a known value", {}, { alternate: tsOther }),
      },
      { site: tsUse(15), target: byEngine("a TypeScript member reached through a known value", undefined, tsUse(2)) },
      ...[7, 8, 11, 16, 17].map((line) => ({ site: tsUse(line) })),
    ];
    await actualAnswers(root, await coldSnapshot(root), cases, [
      { target: tsGood, coverage: "partial" },
      { target: tsOther, coverage: "partial" },
      { target: tsUse(2), coverage: "partial" },
      { target: tsView, coverage: "complete" },
      { target: { ...tsGood, token: "seen" }, coverage: "complete" },
    ]);
  });

  it("uses a declaration-only TS function and interface method without selecting their decoys", async () => {
    const root = await temps.create("declared-return-ts-signatures-");
    await writeFiles(root, {
      "model.ts": TS_FILES["model.ts"],
      "factory.d.ts": [
        'import { Good, Other } from "./model";',
        "export declare function make(): Good;",
        "export declare function makeOther(): Other;",
        "export interface Factory { build(): Good }",
        "export interface DecoyFactory { build(): Other }",
        "",
      ].join("\n"),
      "use.tsx": [
        'import { make, makeOther, Factory, DecoyFactory } from "./factory";',
        "export function Run(factory: Factory, decoy: DecoyFactory) {",
        "  const viaFunction = make(); viaFunction.hit();",
        "  const viaSignature = factory.build(); viaSignature.hit();",
        "  const otherFunction = makeOther(); otherFunction.hit();",
        "  const otherSignature = decoy.build(); otherSignature.hit();",
        "}",
        "",
      ].join("\n"),
    });
    await actualAnswers(
      root,
      await coldSnapshot(root),
      [
        { site: tsUse(3), target: tsGood },
        { site: tsUse(4), target: tsGood },
        { site: tsUse(5), target: tsOther },
        { site: tsUse(6), target: tsOther },
      ],
      [
        { target: tsGood, coverage: "complete" },
        { target: tsOther, coverage: "complete" },
      ],
    );
  });

  it("does not replace an unresolved Go factory result with the package type spelled like the local", async () => {
    const root = await temps.create("declared-return-go-local-type-decoy-");
    await writeFiles(root, {
      "go.mod": GO_FILES["go.mod"],
      "use/types.go": [
        "package use",
        "type cli struct{}",
        "func (*cli) terminate() {}",
        "type other struct{}",
        "func (*other) terminate() {}",
        "type app struct{}",
        "func (*app) connect() (*other, int, error) { return nil, 0, nil }",
        "",
      ].join("\n"),
      "use/use.go": [
        "package use",
        "type command struct { app *app }",
        "func (c *command) run(makeValue func() (*other, int, error)) {",
        "  known := &cli{}",
        "  known.terminate()",
        "  cli, _, _ := c.app.connect()",
        "  cli.terminate()",
        "  { cli, _, _ := makeValue(); cli.terminate() }",
        "}",
        "",
      ].join("\n"),
    });
    const cli = { file: "use/types.go", line: 3, token: "terminate" };
    const other = { ...cli, line: 5 };
    await actualAnswers(
      root,
      await coldSnapshot(root),
      [
        { site: goUse(5, "terminate"), target: cli },
        { site: goUse(7, "terminate"), target: provenGo(other) },
        { site: goUse(8, "terminate"), target: provenGo(other) },
      ],
      [
        {
          target: cli,
          coverage: byEngine("a Go method or field reached through a known value", "partial", "complete"),
        },
        {
          target: other,
          coverage: byEngine("a Go method or field reached through a known value", "partial", "complete"),
        },
      ],
    );
  });

  it.each(["go", "ts"] as const)(
    "invalidates persistent and in-session %s answers as the callee changes",
    async (language) => {
      const root = await temps.create("declared-return-cache-");
      const cacheDir = await temps.create("declared-return-cache-data-");
      const go = language === "go";
      const factory = go ? "factory/factory.go" : "factory.ts";
      const callers = go ? ["use/use.go", "other/use.go"] : ["use.tsx", "other.tsx"];
      const original = go ? GO_FILES["factory/factory.go"] : TS_FILES["factory.ts"];
      const caller = go
        ? 'package use\nimport "example.test/returns/factory"\nfunc run() { x := factory.Build(); x.Hit() }\n'
        : 'import { make } from "./factory";\nexport function Run() {\n  const x = make(); x.hit();\n}\n';
      await writeFiles(root, {
        ...(go
          ? { "go.mod": GO_FILES["go.mod"], "model/model.go": GO_FILES["model/model.go"] }
          : { "model.ts": TS_FILES["model.ts"] }),
        [factory]: original,
        ...Object.fromEntries(callers.map((file) => [file, caller])),
      });
      const source = path.join(root, factory);
      const primary = go ? goGood : tsGood;
      const other = go ? goOther : tsOther;
      const sites = callers.map((file) => ({ ...(go ? goUse(3) : tsUse(3)), file }));
      const options = { threads: 1, cacheStrict: true, logLevel: "silent" } as const;
      const sessionFor = (cache: "memory" | "disk") =>
        createAgentSession({ root, buildOptions: { ...options, cache, cacheDir }, freshness: { policy: "manual" } });
      const memory = sessionFor("memory");
      let disk = sessionFor("disk");
      const check = async (expected: Site | undefined, coverage?: "complete" | "partial", alternate?: Site) => {
        const cases: CallCase[] = sites.map((site) => ({
          site,
          target: expected,
          ...(alternate ? { alternate } : {}),
        }));
        const verify = (snapshot: AgentProjectSnapshot) =>
          actualAnswers(root, snapshot, cases, [
            { target: primary, coverage },
            { target: other, coverage },
          ]);
        const cold = await verify(await coldSnapshot(root, options));
        for (const session of [memory, disk]) {
          session.invalidate();
          expect(await verify(await session.loadProject())).toEqual(cold);
        }
        disk.invalidate();
        closeDiskCacheDatabase(root, { cacheDir });
        disk = sessionFor("disk");
        expect(await verify(await disk.loadProject())).toEqual(cold);
      };
      try {
        await check(primary);
        const changed = go
          ? original.replace("Build() *model.Good", "Build() *model.Other")
          : original.replace("make(): model.Good", "make(): model.Other");
        await fs.writeFile(source, changed);
        await check(other);
        const unannotated = go
          ? original.replace("Build() *model.Good { return nil }", "Build() {}")
          : original.replace("make(): model.Good", "make()");
        await fs.writeFile(source, unannotated);
        await check(undefined);
        const renamed = go
          ? original.replace("func Build()", "func Replacement()")
          : original.replace("function make()", "function replacement()");
        await fs.writeFile(source, renamed);
        await check(undefined);
        const alternate = path.join(path.dirname(source), `alternate.${language}`);
        await fs.writeFile(
          alternate,
          go
            ? 'package factory\nimport "example.test/returns/model"\nfunc Build() *model.Other { return nil }\n'
            : 'import { Other } from "./model";\nexport function make(): Other { return new Other(); }\n',
        );
        if (!go) await fs.writeFile(source, 'export { make } from "./alternate";\n');
        await check(other);
        await fs.rm(alternate);
        await fs.writeFile(source, original);
        await check(primary);
        const moved = path.join(root, `moved.${language}`);
        await fs.rename(source, moved);
        await check(undefined);
        await fs.rename(moved, source);
        await check(primary);
        await fs.rm(source);
        await check(undefined);
        await fs.writeFile(source, original);
        await check(primary);
        if (go) {
          // The callee still resolves to the same representative after an edit to the other file.
          await fs.writeFile(source, `//go:build linux\n\n${original}`);
          const taggedAlternate = path.join(path.dirname(source), "other.go");
          const otherVariant = "//go:build !linux\n\n";
          await fs.writeFile(taggedAlternate, otherVariant + original);
          await check(primary, "complete");
          await fs.writeFile(taggedAlternate, otherVariant + changed);
          const acrossBuilds = byEngine("a Go name selected under different build conditions", false, true);
          if (acrossBuilds) await check(primary, "complete", other);
          else await check(undefined, "partial");
          await fs.writeFile(taggedAlternate, otherVariant + original);
          await check(primary, "complete");
        }
      } finally {
        memory.invalidate();
        disk.invalidate();
        closeDiskCacheDatabase(root, { cacheDir });
        clearMemoryCache();
      }
    },
  );
});
