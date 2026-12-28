/**
 * What belongs to a package and what can be ours, through the public calls. A package, its classes and those of the platform
 * have members of their own. Whatever they hold or give back can be a value that the project handed to them.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { markedSource, type MarkedSource } from "./helpers/marked-source.js";
import { placeKeys } from "./helpers/rename-edits.js";
import {
  REOPENED,
  WARM_BUILDS,
  coldSnapshot,
  probeAnswers,
  snapshotOf,
  warmMatchingCold,
  writeFiles,
} from "./helpers/warm-builds.js";

/** A token on the line with a marker, and which one of several there. */
type Spot = readonly [source: MarkedSource, token: string, marker: string, nth?: number];
const siteAt = ([source, ...token]: Spot) => source.site(...token);
const keysOf = (...spots: readonly Spot[]): string[] =>
  spots.flatMap(([source, ...token]) => placeKeys({ [source.name]: source.text }, [source.at(...token)]));

const roots = createTempRootRegistry();

beforeEach(() => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  clearMemoryCache();
  await roots.cleanup();
});

/** What a cold build says about these uses and declarations of a project with these files. */
async function answersFor(sources: readonly MarkedSource[], uses: readonly Spot[], declarations: readonly Spot[]) {
  const root = await roots.create("cg-packages-");
  await writeFiles(root, Object.fromEntries(sources.map(({ name, text }) => [name, text])));
  const probe = { uses: uses.map(siteAt), declarations: declarations.map(siteAt), rename: true, newName: "renamed" };
  return await probeAnswers(root, await coldSnapshot(root), probe);
}

describe("the members on both sides of a package", () => {
  const APP = markedSource("app.ts", [
    "export class App {",
    "  start(): number { return 1; } // start",
    "  save(): number { return 2; } // save",
    "  add(): number { return 3; } // add",
    "  get(): number { return 4; } // get",
    "  F_OK(): number { return 5; } // F_OK",
    "}",
    "export class Decoy { start(): number { return 6; } } // decoy",
  ]);
  const KIT = markedSource("kit.ts", [
    'export { ctx as held } from "outside";',
    'export { constants as modes } from "node:fs";',
  ]);
  const USE = markedSource("use.ts", [
    'import lib, { Box, ctx, type Ctx } from "outside";',
    'import { App } from "./app";',
    'import * as kit from "./kit";',
    "const app = new App();",
    "lib.keep(app);",
    "export const own = [app.start(), app.save(), app.add(), app.get(), app.F_OK()]; // own",
    "export const foreign = (box: Ctx) => [lib.save(), new Box().save(), box.save(), kit.modes.F_OK]; // foreign",
    "export const holders = [new Set([app]).add(app), new Map([[1, app]]).get(1)]; // holders",
    "export const handed = [ctx.app.start(), kit.held.app.start(), new Map([[1, app]]).get(1)?.start()]; // handed",
    "for (const each of new Set<App>(lib.load())) each.start(); // each",
  ]);

  it.each(["save", "add", "get", "F_OK"])("leaves the list of %s complete beside foreign ones", async (name) => {
    const { references, renames } = await answersFor([APP, KIT, USE], [], [[APP, name, `// ${name}`]]);
    const sites = keysOf([APP, name, `// ${name}`], [USE, name, "// own"]);
    expect(references).toEqual([{ coverage: "complete", sites }]);
    expect(renames).toEqual([{ safe: true, sites }]);
  });

  it("finds no definition for a foreign one, and doubts what a package or an untyped collection holds", async () => {
    const foreign: Spot[] = [1, 2, 3].map((nth) => [USE, "save", "// foreign", nth]);
    const handed: Spot[] = [1, 2, 3].map((nth) => [USE, "start", "// handed", nth]);
    const declarations: Spot[] = [
      [APP, "start", "// start"],
      [APP, "start", "// decoy"],
    ];
    const typed: Spot = [USE, "start", "// each"];
    const answers = await answersFor([APP, KIT, USE], [...foreign, ...handed, typed], declarations);
    expect(answers.gotos).toEqual([...Array<string>(6).fill("not_found"), ...keysOf(declarations[0]!)]);
    const [first] = keysOf(...handed);
    const lists = [keysOf(declarations[0]!, typed, [USE, "start", "// own"]), keysOf(declarations[1]!)];
    expect(answers.references).toEqual(
      lists.map((sites) => ({ coverage: "partial", sites, unaccountedOccurrence: first })),
    );
    expect(answers.renames).toEqual(lists.map((sites) => ({ safe: false, sites })));
  });
});

describe("a call on a type that is only known in part", () => {
  const TYPES = markedSource("types.ts", [
    "export interface Known { save(): number } // known",
    "export interface Own { save(path: string): number; x: number } // own",
    "export interface Other { save(path: string): number } // decoy",
    'export type Open = Known & Omit<Own, "x">;',
  ]);
  const CALL = markedSource("call.ts", [
    'import type { Open, Other } from "./types";',
    "export function go(it: Open, other: Other): number {",
    "  const known = it.save(); // takes nothing",
    '  const unknown = it.save("a"); // takes a path',
    '  return known + unknown + other.save("b"); // of the decoy',
    "}",
  ]);

  it("means the member that is known only if it takes the arguments", async () => {
    const calls: Spot[] = ["takes nothing", "takes a path", "of the decoy"].map((marker) => [CALL, "save", marker]);
    const declarations: Spot[] = ["known", "own", "decoy"].map((marker) => [TYPES, "save", `// ${marker}`]);
    const answers = await answersFor([TYPES, CALL], calls, declarations);
    const [known, own, decoy] = declarations.map((spot) => keysOf(spot)[0]!);
    const [first, second, third] = calls.map((spot) => keysOf(spot)[0]!);
    expect(answers.gotos).toEqual([known, "not_found", decoy]);
    expect(answers.references).toEqual([
      { coverage: "partial", sites: [first, known], unaccountedOccurrence: second },
      { coverage: "partial", sites: [own], unaccountedOccurrence: first },
      { coverage: "partial", sites: [third, decoy], unaccountedOccurrence: first },
    ]);
    expect(answers.renames.map((rename) => typeof rename !== "string" && rename.safe)).toEqual([false, false, false]);
    expect(answers.calls).toEqual([`call.ts:go -> types.ts:save @${first}`, `call.ts:go -> types.ts:save @${third}`]);
  });
});

describe("an import of a package that comes and goes", () => {
  const APP = markedSource("app.js", [
    "export class App { start() { return 1; } } // ours",
    "export class Decoy { start() { return 2; } } // decoy",
  ]);
  const USE = markedSource("use.js", [
    'import { held } from "./bridge";',
    'import { App } from "./app";',
    "export const known = new App().start(); // known",
    "export const through = held.start(); // through",
  ]);
  const OURS = 'import { App } from "./app";\nexport const held = new App();\n';
  const [ours, decoy, known, through] = keysOf(
    [APP, "start", "// ours"],
    [APP, "start", "// decoy"],
    [USE, "start", "// known"],
    [USE, "start", "// through"],
  );
  /** Each text of the module between both, where the use behind it leads, and whether it leaves lists open. */
  const STEPS: readonly [name: string, bridge: string | undefined, leadsTo: string, isOpen: boolean][] = [
    ["the value is ours", OURS, ours!, false],
    ["it comes from a package", 'import { held } from "outside";\nexport { held };\n', "not_found", true],
    ["it comes from Node", 'export { constants as held } from "node:fs";\n', "not_found", false],
    ["it is all that a package has", 'export * as held from "outside";\n', "not_found", false],
    ["it comes from a package again", 'export { box as held } from "outside";\n', "not_found", true],
    ["the module is deleted", undefined, "not_found", true],
    ["the value is ours again", OURS, ours!, false],
  ];

  it.each([...WARM_BUILDS, REOPENED])("changes the lists behind it ($name)", async (warm) => {
    const root = await roots.create("cg-package-import-");
    await writeFiles(root, { [APP.name]: APP.text, [USE.name]: USE.text, "bridge.js": OURS });
    const probe = {
      uses: [USE.site("start", "// known"), USE.site("start", "// through")],
      declarations: [APP.site("start", "// ours"), APP.site("start", "// decoy")],
      rename: true,
      newName: "renamed",
    };
    try {
      for (const [name, bridge, leadsTo, isOpen] of STEPS) {
        if (bridge) await writeFiles(root, { "bridge.js": bridge });
        else await fsp.rm(path.join(root, "bridge.js"));
        const { index, cold } = await warmMatchingCold(warm, root);
        const answers = await probeAnswers(root, await snapshotOf(root, index), probe);
        expect(answers, name).toEqual(await probeAnswers(root, await snapshotOf(root, cold), probe));
        const isOurs = leadsTo === ours;
        const lists = [[ours, known, ...(isOurs ? [through] : [])], [decoy]];
        const doubt = isOpen ? { coverage: "partial", unaccountedOccurrence: through } : { coverage: "complete" };
        expect(answers.gotos, name).toEqual([ours, leadsTo]);
        expect(answers.references, name).toEqual(lists.map((sites) => ({ ...doubt, sites })));
        expect(answers.renames, name).toEqual(lists.map((sites) => ({ safe: !isOpen, sites })));
      }
    } finally {
      closeDiskCacheDatabase(root);
    }
  });
});
