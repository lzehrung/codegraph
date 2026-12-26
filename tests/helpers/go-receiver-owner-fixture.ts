import { rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect } from "vitest";
import { buildProjectIndex, buildProjectIndexIncremental, type ProjectIndex } from "../../src/index.js";
import { defNodeId } from "../../src/graphs/symbol-graph.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../../src/indexer/build-cache.js";
import { fileIdentityKey } from "../../src/util/paths.js";
import {
  expectGoto,
  placeOf,
  withBatch3Fixture,
  type Batch3Fixture,
  type Place,
} from "./csharp-java-batch3-fixture.js";
import { byEngine } from "./engine.js";
import { probeAnswers, siteOf, snapshotOf, type Site } from "./warm-builds.js";

const TYPES = "p/types.go";
const USE = "p/use.go";
const METHOD = "terminate";
const owners = {
  cli: { file: TYPES, line: 3, token: METHOD },
  other: { file: TYPES, line: 5, token: METHOD },
};

const forms = [
  ["viaAlias", "() { o := otherValue(); cli := o; cli.terminate() }", "not_found"],
  ["viaField", "(h holder) { cli := h.next; cli.terminate() }", "not_found"],
  ["viaVar", "() { o := otherValue(); var cli = o; cli.terminate() }", "not_found"],
  ["viaVarList", "() { o := otherValue(); var cli, x = o, 1; _ = x; cli.terminate() }", "not_found"],
  ["viaVarGroup", "() { o := otherValue(); var ( cli = o; ); cli.terminate() }", "not_found"],
  ["viaRange", "(xs []*other) { for _, cli := range xs { cli.terminate() } }", "other"],
  ["viaReceive", "(ch chan *other) { select { case cli := <-ch: cli.terminate() } }", "not_found"],
  ["viaTypeSwitch", "(v any) { switch cli := v.(type) { case *other: cli.terminate() } }", "not_found"],
  ["viaAssignment", "() { var cli *other; cli = otherValue(); cli.terminate() }", "other"],
  ["viaWrittenAssignment", "() { o := otherValue(); var cli *other; cli = o; cli.terminate() }", "other"],
  ["viaClosure", "() { o := otherValue(); cli := o; func() { cli.terminate() }() }", "not_found"],
  ["viaExternal", "(cli ext.Client) { cli.terminate() }", "not_found"],
  ["viaFuncParam", "(cli func()) { cli.terminate() }", "not_found"],
  ["viaType", "() { var c cli; c.terminate() }", "cli"],
  ["viaComposite", "() { cli{}.terminate() }", "cli"],
  ["viaPointer", "() { c := &cli{}; c.terminate() }", "cli"],
  ["viaFactory", "() { cli := newCli(); cli.terminate() }", "cli"],
  ["viaMethod", "() { cli.terminate() }", "cli", "(cli *cli) "],
  ["viaParam", "(cli *cli) { cli.terminate() }", "cli"],
  ["viaSecondSlot", "() { x, cli := 1, otherValue(); _ = x; cli.terminate() }", "other"],
  ["viaResultList", "() { cli, err := get(); _ = err; cli.terminate() }", "other"],
  // An untyped collection stays conservative.
  ["viaSameTypeRange", "() { for _, cli := range []*cli{} { cli.terminate() } }", "not_found"],
  // A local starts after its declaration, so a same-named type in its initializer is the type.
  ["viaSameTypeLiteral", "() { cli := cli{}; cli.terminate() }", "cli"],
  ["viaSameTypeVar", "() { var cli cli; cli.terminate() }", "cli"],
] as const;

const header = ["package p", 'import "example.test/receiver-owner/ext"', "type holder struct{ next *other }"];
export const GO_RECEIVER_OWNER_SOURCES = {
  "go.mod": "module example.test/receiver-owner\n\ngo 1.23\n",
  [TYPES]: [
    "package p",
    "type cli struct{}",
    "func (cli) terminate() {}",
    "type other struct{}",
    "func (*other) terminate() {}",
    "func newCli() *cli { return &cli{} }",
    "func otherValue() *other { return &other{} }",
    "func get() (*other, error) { return &other{}, nil }",
    "",
  ].join("\n"),
  [USE]: [...header, ...forms.map(([name, suffix, , receiver]) => `func ${receiver ?? ""}${name}${suffix}`), ""].join(
    "\n",
  ),
};

const valueOwners: Partial<Record<(typeof forms)[number][0], keyof typeof owners>> = {
  viaAlias: "other",
  viaField: "other",
  viaVar: "other",
  viaVarList: "other",
  viaVarGroup: "other",
  viaReceive: "other",
  viaTypeSwitch: "other",
  viaClosure: "other",
  viaSameTypeRange: "cli",
};
const calls = forms.map(([name, , owner], index) => ({
  owner: byEngine("a Go method or field reached through a known value", owner, valueOwners[name] ?? owner),
  use: { file: USE, line: header.length + index + 1, token: METHOD },
  caller: { file: USE, line: header.length + index + 1, token: name },
}));

export async function expectGoReceiverOwnerGoto(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  for (const { owner, use } of calls) {
    await expectGoto(fixture, index, use, owner === "not_found" ? owner : owners[owner]);
  }
}

export async function expectGoReceiverOwnerReferences(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  const declarations = Object.entries(owners);
  const { references, renames } = await probeAnswers(fixture.root, await snapshotOf(fixture.root, index), {
    uses: [],
    declarations: declarations.map(([, declaration]) => declaration),
    rename: true,
  });
  // The receiver from the missing package is still an exact location of doubt, not a use of either method.
  const unknown = calls.find(({ caller }) => caller.token === "viaExternal")!.use;
  const { line, column } = placeOf(fixture.sources, unknown);
  const witness = byEngine("the place of a doubt", {}, { unaccountedOccurrence: `${unknown.file}:${line}:${column}` });
  expect(references).toEqual(
    declarations.map(([owner, declaration]) => {
      const uses = calls.filter((call) => call.owner === owner).map((call) => call.use);
      const sites = [declaration, ...uses].map((place) => {
        const { line, column } = placeOf(fixture.sources, place);
        return `${place.file}:${line}:${column}`;
      });
      return { coverage: "partial", sites: sites.sort(), ...witness };
    }),
  );
  expect(renames).toMatchObject([{ safe: false }, { safe: false }]);
}

export async function expectGoReceiverOwnerGraph(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  const { symbolGraph } = await snapshotOf(fixture.root, index);
  const location = (place: Place) => {
    const { line, column } = placeOf(fixture.sources, place);
    return `${place.file}:${line}:${column}`;
  };
  const idAt = (place: Place) => {
    const { line, column } = placeOf(fixture.sources, place);
    const file = fixture.files[place.file]!;
    const def = index.byFile.get(fileIdentityKey(file))?.locals.find(({ range }) => {
      return range.start.line === line && range.start.column === column;
    });
    if (!def) throw new Error(`Missing definition at ${location(place)}`);
    return defNodeId(def);
  };
  const sites = new Set(calls.map(({ use }) => location(use)));
  const found = symbolGraph.edges.flatMap((edge) => {
    if (edge.label !== "calls" || !edge.site) return [];
    const site = siteOf(fixture.root, edge.site.file, edge.site.range);
    return sites.has(site) ? [`${edge.from} -> ${edge.to} @${site}`] : [];
  });
  const expected = calls.flatMap(({ caller, owner, use }) =>
    owner === "not_found" ? [] : [`${idAt(caller)} -> ${idAt(owners[owner])} @${location(use)}`],
  );
  expect(found.sort()).toEqual(expected.sort());
}

export async function expectGoReceiverOwnerCacheTransitions(cache: "memory" | "disk"): Promise<void> {
  const source = "package p\ntype cli struct{}\nfunc (cli) terminate() {}\n";
  const main = "package p\nfunc run() { cli := struct{}{}; cli.terminate() }\n";
  await withBatch3Fixture(`cg-go-owner-${cache}-`, { "main.go": main }, async ({ root }) => {
    const consumer = path.join(root, "main.go");
    const original = path.join(root, "owner.go");
    const moved = path.join(root, "moved.go");
    const options = { threads: 1, logLevel: "silent" } as const;
    const use: Site = { file: "main.go", line: 2, token: METHOD };
    const check = async (file?: string, proven = false) => {
      const probe = { uses: [use], declarations: file ? [{ file, line: 3, token: METHOD }] : [], rename: !!file };
      const answer = async (index: ProjectIndex) => probeAnswers(root, await snapshotOf(root, index), probe);
      const cold = await answer(await buildProjectIndex(root, { ...options, cache: "off" }));
      expect(await answer(await buildProjectIndexIncremental(root, { ...options, cache }))).toEqual(cold);
      if (cache === "disk") {
        closeDiskCacheDatabase(root);
        expect(await answer(await buildProjectIndex(root, { ...options, cache }))).toEqual(cold);
      }
      expect(cold.gotos).toEqual([proven ? `${file}:3:12` : "not_found"]);
      expect(cold.calls).toEqual(proven ? [`main.go:run -> ${file}:terminate @main.go:2:28`] : []);
      if (file && !proven) expect(cold.renames).toMatchObject([{ safe: false }]);
    };
    try {
      await check();
      await writeFile(original, source);
      await check("owner.go");
      await writeFile(consumer, "package p\nfunc run() { var c *cli; c.terminate() }\n");
      await check("owner.go", true);
      await rename(original, moved);
      await check("moved.go", true);
      await rm(moved);
      await check();
      await writeFile(original, source);
      await check("owner.go", true);
      await writeFile(consumer, main);
      await check("owner.go");
      const peer = path.join(root, "peer.go");
      await writeFile(peer, "package p\nfunc peer() {}\n");
      await check("owner.go");
      await writeFile(
        peer,
        "package p\nfunc peer(v any) {\n\tswitch cli := v.(type) {\n\tcase *cli:\n\t\tcli.terminate()\n\t}\n}\n",
      );
      const switched: Site = { file: "peer.go", line: 5, token: METHOD };
      const switchProbe = {
        uses: [switched],
        declarations: [{ file: "owner.go", line: 3, token: METHOD }],
        rename: true,
      };
      const switchAnswer = async (index: ProjectIndex) =>
        probeAnswers(root, await snapshotOf(root, index), switchProbe);
      const coldSwitch = await switchAnswer(await buildProjectIndex(root, { ...options, cache: "off" }));
      expect(await switchAnswer(await buildProjectIndexIncremental(root, { ...options, cache }))).toEqual(coldSwitch);
      if (cache === "disk") {
        closeDiskCacheDatabase(root);
        expect(await switchAnswer(await buildProjectIndex(root, { ...options, cache }))).toEqual(coldSwitch);
      }
      // The case clause supplies a type. A separate unresolved selector on the empty struct still blocks rename.
      expect(coldSwitch.gotos).toEqual(
        byEngine("a Go method or field reached through a known value", ["not_found"], ["owner.go:3:12"]),
      );
      expect(coldSwitch.renames).toEqual([
        {
          safe: false,
          sites: byEngine(
            "a Go method or field reached through a known value",
            ["owner.go:3:12"],
            ["owner.go:3:12", "peer.go:5:7"],
          ),
        },
      ]);
    } finally {
      clearMemoryCache();
      closeDiskCacheDatabase(root);
    }
  });
}
