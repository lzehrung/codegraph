/**
 * A namespace in parts, through the public calls: a dotted name, a body on the next line, and what a block adds from
 * another module. Each name of `namespace A.B {}` has a scope of its own, so each can be asked for, renamed and hidden.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import { buildProjectIndexIncremental, findReferences, goToDefinition, symbolId } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { markedSource, type MarkedSource } from "./helpers/marked-source.js";
import { placeKeys } from "./helpers/rename-edits.js";
import {
  WARM_BUILDS,
  coldSnapshot,
  detailedEdges,
  moveFile,
  probeAnswers,
  requestAt,
  snapshotOf,
  warmMatchingCold,
  writeFiles,
  type WarmBuild,
} from "./helpers/warm-builds.js";

const KIT = markedSource("kit.ts", [
  "export const base = 1; // base",
  "export function open(): number { return 0; } // outer open",
  "export namespace Kit.Parts { // first part",
  "  export const near = 2; // near",
  "}",
  "export namespace Kit.Parts.Deep { // second part",
  "  export interface Row { id: number } // Row",
  "  export function open(): number { return base; } // deep open",
  "  export const twice = open() + near; // deep call",
  "}",
  "namespace Own // The body stands on the next line.",
  "{",
  "  export function open(): number { return 3; } // own open",
  "  export const again = open(); // own call",
  "}",
]);
const CUT = markedSource("cut.ts", [
  "export function open(): number { return 4; } // cut open",
  "namespace Cut { export function open(): number { return 5; } } // cut own",
  "namespace Cut // This one has no body.",
  "void 0;",
  "{ open(); } // cut call",
]);
const MORE = markedSource("more.ts", [
  'import "./kit";',
  'declare module "./kit" {',
  "  namespace Kit.Parts.Deep { // added part",
  "    interface Extra { text: string } // Extra",
  "  }",
  "}",
]);
const USE = markedSource("use.ts", [
  'import { Kit } from "./kit"; // import',
  "export const row: Kit.Parts.Deep.Row = { id: Kit.Parts.Deep.open() }; // row",
  'export const extra: Kit.Parts.Deep.Extra = { text: "" }; // extra',
]);
const DECOY = markedSource("decoy.ts", [
  "export namespace Other.Parts.Deep { // decoy part",
  "  export interface Row { id: number } // decoy Row",
  "  export interface Extra { text: string } // decoy Extra",
  "  export function open(): number { return 6; } // decoy open",
  "}",
  "export const row: Other.Parts.Deep.Row = { id: Other.Parts.Deep.open() }; // decoy row",
  'export const extra: Other.Parts.Deep.Extra = { text: "" }; // decoy extra',
]);
const SOURCES = Object.fromEntries([KIT, CUT, MORE, USE, DECOY].map(({ name, text }) => [name, text]));

/** A token on the line with a marker, and which one of several there. */
type Spot = readonly [source: MarkedSource, token: string, marker: string, nth?: number];
const siteAt = ([source, ...token]: Spot) => source.site(...token);
const keysOf = (spots: readonly Spot[]): string[] =>
  placeKeys(
    SOURCES,
    spots.map(([source, ...token]) => source.at(...token)),
  );

/** Every thing with the places that declare it, the first one first, and all that use it. */
const THINGS: readonly { declared: readonly [Spot, ...Spot[]]; uses: readonly Spot[] }[] = [
  {
    declared: [
      [KIT, "Kit", "first part"],
      [KIT, "Kit", "second part"],
      [MORE, "Kit", "added part"],
    ],
    uses: [
      [USE, "Kit", "import"],
      [USE, "Kit", "row"],
      [USE, "Kit", "row", 2],
      [USE, "Kit", "extra"],
    ],
  },
  {
    declared: [
      [KIT, "Parts", "first part"],
      [KIT, "Parts", "second part"],
      [MORE, "Parts", "added part"],
    ],
    uses: [
      [USE, "Parts", "row"],
      [USE, "Parts", "row", 2],
      [USE, "Parts", "extra"],
    ],
  },
  {
    declared: [
      [KIT, "Deep", "second part"],
      [MORE, "Deep", "added part"],
    ],
    uses: [
      [USE, "Deep", "row"],
      [USE, "Deep", "row", 2],
      [USE, "Deep", "extra"],
    ],
  },
  { declared: [[KIT, "Row", "Row"]], uses: [[USE, "Row", "row"]] },
  { declared: [[MORE, "Extra", "Extra"]], uses: [[USE, "Extra", "extra"]] },
  { declared: [[KIT, "base", "base"]], uses: [[KIT, "base", "deep open"]] },
  { declared: [[KIT, "near", "near"]], uses: [[KIT, "near", "deep call"]] },
  {
    declared: [[KIT, "open", "deep open"]],
    uses: [
      [KIT, "open", "deep call"],
      [USE, "open", "row"],
    ],
  },
  { declared: [[KIT, "open", "own open"]], uses: [[KIT, "open", "own call"]] },
  { declared: [[KIT, "open", "outer open"]], uses: [] },
  { declared: [[CUT, "open", "cut open"]], uses: [[CUT, "open", "cut call"]] },
  { declared: [[CUT, "open", "cut own"]], uses: [] },
  {
    declared: [[DECOY, "Parts", "decoy part"]],
    uses: [
      [DECOY, "Parts", "decoy row"],
      [DECOY, "Parts", "decoy row", 2],
      [DECOY, "Parts", "decoy extra"],
    ],
  },
  { declared: [[DECOY, "Extra", "decoy Extra"]], uses: [[DECOY, "Extra", "decoy extra"]] },
];

/** The questions about every thing, as far as their files are there. */
const probeWithout = (gone?: MarkedSource) => ({
  uses: THINGS.flatMap(({ uses }) => uses.filter(([source]) => source !== gone).map(siteAt)),
  declarations: THINGS.flatMap(({ declared: [first] }) => (first[0] === gone ? [] : [siteAt(first)])),
  rename: true,
  newName: "renamed",
  detail: true,
});

const WHOLE = {
  gotos: THINGS.flatMap(({ declared: [first], uses }) => uses.map(() => keysOf([first])[0])),
  references: THINGS.map(({ declared, uses }) => ({ coverage: "complete", sites: keysOf([...declared, ...uses]) })),
  renames: THINGS.map(({ declared, uses }) => ({ safe: true, sites: keysOf([...declared, ...uses]), warnings: [] })),
};

const NOT_FOUND = { status: "not_found" };

type Step = { name: string; change: (root: string) => Promise<void>; gone?: MarkedSource; lost?: Spot };
const write =
  ({ name, text }: MarkedSource, changed = text) =>
  (root: string) =>
    writeFiles(root, { [name]: changed });
const STEPS: readonly Step[] = [
  { name: "the project is built", change: write(KIT) },
  {
    name: "a dotted name gets longer",
    change: write(KIT, KIT.text.replace("Parts.Deep", "Parts.Deep.Deep")),
    lost: [USE, "Row", "row"],
  },
  { name: "the name is as it was", change: write(KIT) },
  {
    name: "the block is deleted",
    change: (root) => fsp.rm(path.join(root, MORE.name)),
    gone: MORE,
    lost: [USE, "Extra", "extra"],
  },
  { name: "the block is there again", change: write(MORE) },
  {
    name: "the module is moved away",
    change: (root) => moveFile(root, KIT.name, "away/kit.ts"),
    gone: KIT,
    lost: [USE, "Parts", "extra"],
  },
  { name: "the module is moved back", change: (root) => moveFile(root, "away/kit.ts", KIT.name) },
];

const REOPENED: WarmBuild = {
  name: "disk update after closing",
  build: async (root, report) => {
    closeDiskCacheDatabase(root);
    clearMemoryCache();
    return await buildProjectIndexIncremental(root, { cache: "disk", threads: 1, logLevel: "silent", report });
  },
};

const roots = createTempRootRegistry();

beforeEach(() => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  clearMemoryCache();
  await roots.cleanup();
});

describe("a namespace in parts", () => {
  it.each([...WARM_BUILDS, REOPENED])("answers for each of its names, also after edits ($name)", async (warm) => {
    const root = await roots.create("cg-namespace-parts-");
    await writeFiles(root, SOURCES);
    try {
      for (const { name, change, gone, lost } of STEPS) {
        await change(root);
        const { index, cold } = await warmMatchingCold(warm, root);
        const snapshot = await snapshotOf(root, index);
        const probe = probeWithout(gone);
        const answers = await probeAnswers(root, snapshot, probe);
        expect(answers, name).toEqual(await probeAnswers(root, await snapshotOf(root, cold), probe));
        const isWhole = !lost;
        if (isWhole) expect(answers, name).toMatchObject(WHOLE);
        else expect(await goToDefinition(index, await requestAt(root, siteAt(lost))), name).toMatchObject(NOT_FOUND);
        // Nothing here is written to extend anything.
        expect(detailedEdges(root, snapshot.symbolGraph, "extends"), name).toEqual([]);
      }
    } finally {
      closeDiskCacheDatabase(root);
    }
  });

  it.each<[string, Spot, string, string[]]>([
    ["takes the name of a part beside it", [KIT, "near", "near"], "Deep", ["name_collision"]],
    ["would hide behind a name of a part around its use", [KIT, "base", "base"], "near", ["shadowing"]],
    ["is new in every part", [KIT, "near", "near"], "fresh", []],
    ["is only known in another namespace", [KIT, "near", "near"], "Other", []],
  ])("judges a new name that %s", async (_label, spot, newName, reasons) => {
    const root = await roots.create("cg-namespace-names-");
    await writeFiles(root, SOURCES);
    const snapshot = await coldSnapshot(root);
    const found = await findReferences(snapshot.index, await requestAt(root, siteAt(spot)));
    if (found.status !== "ok") throw new Error(found.reason);
    const preview = await previewRenameInSnapshot(snapshot, { root, handle: symbolId(found.definition), newName });
    expect(preview.safe).toBe(!reasons.length);
    expect([...preview.conflicts, ...preview.unsafeSites].map(({ reason }) => reason)).toEqual(reasons);
  });
});
