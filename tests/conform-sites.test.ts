import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildProjectIndex, buildProjectIndexIncremental, goToDefinition } from "../src/index.js";
import { writeRecording, writeSites } from "../scripts/conform/archive.mjs";
import {
  checkBaseline,
  checkPinned,
  checkRecording,
  describeRecording,
  readBaseline,
} from "../scripts/conform/baseline.mjs";
import { createCapture } from "../scripts/conform/capture.mjs";
import { contract } from "../scripts/conform/format.mjs";
import { breakEngine, withCursors } from "../scripts/conform/mutants.mjs";
import { loadEngine, replayRecorded } from "../scripts/conform/replay.mjs";
import { labelStale, recordSites, replaySites } from "../scripts/conform/sites.mjs";
import type { ProjectState, SiteFile } from "../scripts/conform/sites.mjs";
import { projectStates, siteCases, visits } from "../scripts/conform/states.mjs";
import { mkTmpDir } from "./helpers/filesystem.js";
import { byEngine } from "./helpers/engine.js";

const files = {
  "decoy.ts": "export function pick() {}\n",
  "lib.ts":
    'export function pick(value: string) {\n  return value;\n}\nexport class Box {\n  save() {}\n  "as-is"() {}\n}\n',
  "use.ts": [
    'import { pick, Box } from "./lib";',
    'const word: "pick" = "\u00e9"; pick(word);',
    'export const run = () => pick("b"); // pick',
    "export const keep = (box: Box, other) => [box.save(), other.save()]; // @known-gap untyped_receiver",
    "",
  ].join("\n"),
};

/** The first name whose rename an engine refuses. */
const firstUnsafe = byEngine("the order of declarations", "lib.ts:1:17 pick rename to Box", "lib.ts:5:3 save rename");

type States = Record<string, ProjectState>;
type Case = { id: string; steps: { op: string }[] };
type Recording = { suite: { tests: object[]; cases: Case[] }; blobs: object; base: string; states: States };

/** One test that builds, asks a single question, edits the declaring file and updates. */
async function record(): Promise<Recording> {
  const root = await mkTmpDir("cg-sites-record-");
  for (const [name, source] of Object.entries(files)) fs.writeFileSync(path.join(root, name), source);
  const trace = createCapture([root]);
  trace.begin("test", "an edit moves a declaration");
  const args = [root, { cache: "memory", threads: 1 }] as const;
  const index = await trace.invoke("buildProjectIndex", args, () => buildProjectIndex(...args));
  const request = { file: path.join(root, "use.ts"), line: 3, column: 26 };
  await trace.invoke("goToDefinition", [index, request], () => goToDefinition(index, request));
  fs.writeFileSync(path.join(root, "lib.ts"), `// moved\n${files["lib.ts"]}`);
  await trace.invoke("buildProjectIndexIncremental", args, () => buildProjectIndexIncremental(...args));
  const { blobs, excluded, ...suite } = trace.finish();
  expect(excluded).toEqual([]);
  const base = await mkTmpDir("cg-sites-replay-");
  return { suite, blobs, base, states: await recordSites(suite, blobs, base) };
}

let recorded: Recording;
beforeAll(async () => {
  recorded = await record();
});

describe("engine conformance at every name", () => {
  async function replay(api: object, states = recorded.states) {
    const { suite, blobs, base } = recorded;
    return replaySites(suite, states, blobs, base, api);
  }
  async function broken(name: string) {
    return breakEngine(withCursors(await loadEngine(), recorded.suite), name);
  }

  it("asks about each distinct project after a fresh build, and about both indexes after an update", async () => {
    const [first, edited] = Object.values(recorded.states);
    expect([first.asked, edited.asked]).toEqual([
      ["c1 g1", "c1 g1 after g2"],
      ["c1 g2-fresh", "c1 g2"],
    ]);
    const names = (rows: { name: string }[]) => rows.map((row) => row.name);
    expect(first.files.map((file) => [file.path, names(file.identifiers), names(file.declarations)])).toEqual([
      ["decoy.ts", ["pick"], ["pick"]],
      [
        "lib.ts",
        ["pick", "value", "value", "Box", "save"],
        byEngine(
          "a quoted name",
          ["pick", "Box", "value", "save", '"as-is"'],
          ["pick", "value", "Box", "save", "as-is"],
        ),
      ],
      [
        "use.ts",
        // prettier-ignore
        ["pick", "Box", "word", "pick", "word", "run", "pick", "keep", "box", "Box", "other", "box", "save", "other", "save"],
        ["word", "run", "keep", "box", "other"],
      ],
    ]);
    // An engine refuses a quoted new name and doubts a quoted old one. What it would edit is still worth asking.
    const doubted = (column: number) => [
      expect.stringMatching(`^edit lib.ts:6:${column}`),
      expect.stringMatching(`^doubt lib.ts:6:${column}.*unsupported_syntax`),
    ];
    expect(first.files[1].declarations.at(-1)).toMatchObject(
      byEngine(
        "a quoted name",
        { newName: '"conformRenamed"', refused: true, rename: doubted(3) },
        { newName: "conformRenamed", rename: ["unsafe omitted=0", ...doubted(4)] },
      ),
    );
    const result = await replay(await loadEngine());
    // At three indexes: both ends of 21 names, a word in a comment and in a string, references and a rename for 11
    // declarations, references from 7 uses, 10 renames to a taken name, and the graph. The replaced index is asked for
    // definitions only.
    const questions = 3 * (2 * 21 + 2 + 2 * 11 + 7 + 10 + 1) + 21;
    expect(result).toEqual({ cases: 1, questions, projects: 2, sites: 2 * (21 + 2 + 11), failures: [] });
  });

  it("refuses a dropped, added or moved position and a dropped project", async () => {
    const engine = await loadEngine();
    async function altered(change: (states: States, use: SiteFile) => void) {
      const states = structuredClone(recorded.states);
      change(states, Object.values(states)[0].files[2]);
      return (await replay(engine, states)).failures.map((failure: { error?: string }) => failure.error);
    }
    expect(await altered((_, use) => use.identifiers.pop())).toEqual([
      expect.stringContaining("use.ts: missing position: 14 of 15 identifiers"),
    ]);
    expect(await altered((_, use) => use.declarations.push(use.declarations[0]))).toEqual([
      expect.stringContaining("use.ts: extra position: 6 of 5 declarations"),
    ]);
    expect(await altered((_, use) => use.identifiers[3].column++)).toEqual([
      expect.stringContaining("a position changed"),
    ]);
    await expect(altered((states) => delete states[Object.keys(states)[1]])).rejects.toThrow(/c1 g2, not at no build/);
  });

  it.each([
    ["definition: first declaration with the name", "lib.ts:1:17 pick definition", /^lib/, /^decoy.ts:1:17/],
    [
      "definition: only at the first letter of a name",
      "decoy.ts:1:20 pick definition inside the name",
      /^decoy/,
      /^not_found$/,
    ],
    [
      "definition: a name in a comment or string",
      byEngine(
        "a place without a name",
        "use.ts:3:40 pick definition of a mention",
        "use.ts:2:14 pick definition of a mention",
      ),
      /^not_found$/,
      /^decoy.ts/,
    ],
    ["definition: previous generation after an edit", "use.ts:1:10 pick definition", /^lib.ts:2:17/, /^lib.ts:1:17/],
    [
      "definition: an old reader sees the new generation",
      "lib.ts:1:17 pick definition from the old index",
      /^lib.ts:1:17/,
      /^not_found$/,
    ],
    ["same decoy in definition, references and graph", "decoy.ts:1:17 pick definition", /^decoy/, /^lib.ts:1:17/],
    ["position: column one too far after a non-ASCII character", "lib.ts:1:17 pick references", /:2:27-/, /:2:28-/],
    ["references: one importing file skipped", "lib.ts:1:17 pick references", /^use use.ts:1:10/, /^nothing$/],
    ["references: two change places", "lib.ts:1:17 pick references", /^use use.ts:2:27/, /^use use.ts:3:26/],
    [
      "references: at a use, those of the first declaration with the name",
      "use.ts:3:26 pick references from a use",
      /^definition lib/,
      /^definition decoy/,
    ],
    ["references: always complete", "lib.ts:5:3 save references", /^partial .*"use.ts"/, /^complete/],
    [
      "rename: taken names not reported",
      byEngine("the order of declarations", "lib.ts:1:17 pick rename to Box", "use.ts:2:7 word rename to run"),
      /^unsafe/,
      /^safe/,
    ],
    ["rename: always safe", firstUnsafe, /^unsafe/, /^safe/],
    [
      "graph: a call site dropped",
      "use.ts:4:47 save graph",
      /-\[calls\]-> .* site=4:47@\d+:\d+$/,
      /-> lib.ts::save@5:3$/,
    ],
    ["declarations: the last one in a file missing", "decoy.ts:1:17 pick declaration", /function "pick"/, /^nothing$/],
  ])("catches %s", async (name, where, right, wrong) => {
    const [failure] = (await replay(await broken(name))).failures;
    expect(`${failure.at} ${failure.name} ${failure.question}`).toBe(where);
    expect(failure.expected).toMatch(right);
    expect(failure.actual).toMatch(wrong);
  });

  it("catches an engine that finds nothing at a name no test asks about, which the recorded questions pass", async () => {
    const { suite, blobs, base } = recorded;
    const engine = await broken("definition: nothing at a name no test asks about");
    expect((await replayRecorded(suite.cases, blobs, base, engine)).failures).toEqual([]);
    const { failures } = await replay(engine);
    const missed = { visit: "c1 g1", at: "use.ts:2:27", question: "definition", actual: "not_found" };
    expect(failures).toContainEqual(expect.objectContaining(missed));
    // The TypeScript engine answers `word` inside the string next to it, so finding nothing there may be better.
    const gap = "the declaration around a comment, string or keyword";
    const inString = failures.filter(({ visit, at }) => visit === "c1 g1" && at === "use.ts:2:14");
    expect(inString.map((failure) => failure.gap)).toEqual(byEngine("a place without a name", [gap], []));
    expect(failures).not.toContainEqual(expect.objectContaining({ visit: "c1 g1", at: "use.ts:3:26" }));
  });

  it("lets an engine repeat or correct what the recorded one gets wrong after an update, and nothing else", async () => {
    const states = structuredClone(recorded.states);
    const stale = await broken("definition: previous generation after an edit");
    labelStale(states, (await replay(stale, states)).failures);
    expect((await replay(stale, states)).failures).toEqual([]);

    const corrected = (await replay(await loadEngine(), states)).failures;
    expect(corrected.map(({ visit, gap }) => `${visit}: ${gap}`)).toContain("c1 g2: stale after an update");
    expect(corrected.filter(({ gap }) => !gap)).toEqual([]);
    const { failures } = await replay(await broken("definition: first declaration with the name"), states);
    const other = failures.find(({ visit, at }) => visit === "c1 g2" && at === "use.ts:1:10");
    expect(other?.actual).toMatch(/^decoy.ts/);
    expect(other).not.toHaveProperty("gap");
    expect(() => labelStale(states, failures)).toThrow(/not repeatable: c1 g1/);
  });

  it("names the known gap when an engine finds what the recorded one could not", async () => {
    const { failures } = await replay(await broken("definition: guessed from the name when unproven"));
    const { at, expected: right, actual, gap } = failures[0];
    expect([at, right, gap]).toEqual(["use.ts:4:61", "not_found", "untyped_receiver"]);
    expect(actual).toContain('lib.ts:5:3-5:7@77:81 function "save"');
  });

  const replayByContract = async (api: object, states = recorded.states) => {
    const { suite, blobs, base } = recorded;
    return replaySites(suite, states, blobs, base, api, { byContract: true });
  };

  /** The recorded answers with details that the contract leaves out: another order, `via`, extra fields, doubts. */
  function withOtherDetails(states: States): States {
    const onlyName = / via=\{"exportedName":"(?:[^"\\]|\\.)*"\}/;
    const retold = (definition: string) => {
      if (onlyName.test(definition)) return definition.replace(onlyName, "");
      const name = / ("(?:[^"\\]|\\.)*")(?= prov=|$)/.exec(definition)?.[1];
      if (!name || definition.includes(" via=")) return definition;
      return definition.replace(/(?= prov=|$)/, () => ` via={"exportedName":${name}}`);
    };
    const reversedUses = (references: string[]) => {
      const uses = references.filter((line) => line.startsWith("use "));
      return [...references.filter((line) => !line.startsWith("use ")), ...uses.reverse()];
    };
    const altered = structuredClone(states);
    for (const state of Object.values(altered)) {
      for (const file of state.files) {
        for (const row of file.identifiers) row.definition = retold(row.definition);
        for (const row of file.declarations) {
          row.references = reversedUses(row.references);
          row.rename = row.rename.filter((line) => !line.startsWith("doubt "));
        }
      }
      state.graph = state.graph.toReversed().map((row) => row.replace('"kind":', '"lineSpan":7,"kind":'));
    }
    return altered;
  }

  it("by the contract, passes answers that differ only in what it does not compare", async () => {
    const states = withOtherDetails(recorded.states);
    const exact = (await replay(await loadEngine(), states)).failures;
    const questions = new Set(exact.map(({ question }) => question));
    expect([...questions]).toEqual(expect.arrayContaining(["definition", "references", "rename", "graph"]));
    expect((await replayByContract(await loadEngine(), states)).failures).toEqual([]);
  });

  it.each([
    ["definition: first declaration with the name", "lib.ts:1:17 pick definition"],
    ["references: one importing file skipped", "lib.ts:1:17 pick references"],
    ["references: always complete", "lib.ts:5:3 save references"],
    ["rename: always safe", firstUnsafe],
  ])("by the contract, still catches %s", async (name, where) => {
    const [failure] = (await replayByContract(await broken(name))).failures;
    expect(`${failure.at} ${failure.name} ${failure.question}`).toBe(where);
    expect(failure.key).toMatch(/ [0-9a-f]{16}$/);
  });
});

describe("captured projects", () => {
  const settings = { languageExtensions: { $undefined: true }, discovery: {}, graph: {} };
  const write = (file: string, blob: string) => ({ op: "write", path: file, blob, stamp: 1 });
  const build = (generation: string, files: string[], options: object, parent?: string) => ({
    op: parent ? "update" : "build",
    generation,
    parent,
    test: "test",
    input: { options },
    effective: { ...settings, selected: files.map((file) => ({ $path: file })) },
  });

  it("are one for the same files, reached in another order or by a moved directory, but not under other settings", () => {
    const suite = {
      tests: [],
      cases: [
        { id: "c1", steps: [write("a.ts", "A"), write("d/b.ts", "B"), build("g1", ["a.ts", "d/b.ts"], {})] },
        {
          id: "c2",
          steps: [
            write("old/b.ts", "B"),
            write("a.ts", "A"),
            build("g1", ["a.ts", "old/b.ts"], { cache: "memory" }),
            { op: "move", dir: true, from: "old", path: "d" },
            build("g2", ["a.ts", "d/b.ts"], { cache: "memory" }, "g1"),
            build("g3", ["a.ts", "d/b.ts"], { cache: "memory" }, "g2"),
            build("g4", ["a.ts"], { cache: "memory" }, "g3"),
            { op: "build", kind: "collectGraph", generation: "g5", test: "test", input: { options: {}, files: [] } },
          ],
        },
      ],
    };
    const states = projectStates(suite);
    expect(states.get("c2 g2")).toBe(states.get("c1 g1"));
    expect(new Set(states.values()).size).toBe(4);
    // The moved project is known, so only its two updates are new. The narrowed selection is a project of its own, and
    // so is the whole project behind a file graph, which needs an index to be asked. An index is asked again once an
    // update has replaced it by another project.
    expect(Object.values(visits(siteCases(suite, states)))).toEqual([
      ["c1 g1", "c2 g2", "c2 g3", "c2 g3 after g4"],
      ["c2 g1", "c2 g1 after g2"],
      ["c2 g4-fresh", "c2 g4"],
      ["c2 g5-fresh"],
    ]);
  });
});

describe("the reviewed recording", () => {
  const files = ["tests/a.test.ts", "tests/b.test.ts"];
  /** Two suites with the same case, and the changes of a later recording. */
  async function write({ suites = files, cases = recorded.suite.cases, states = recorded.states } = {}) {
    const directory = await mkTmpDir("cg-recording-");
    const { suite, blobs } = recorded;
    const layer = { families: { c1: ["typescript"] }, states };
    const engine = { revision: "0123456789".repeat(4) };
    const manifest = writeRecording(
      directory,
      engine,
      suites.map((file) => ({ file, excluded: [{ test: "skipped", reason: "spy or mock" }], ...suite, cases, blobs })),
    );
    writeSites(directory, manifest, new Map(suites.map((file) => [file, layer])));
    return directory;
  }

  it("is refused with a question, a name or a suite less, however well it replays", async () => {
    const directory = await write();
    const baseline = describeRecording(directory);
    // In each suite: one definition, and the modules and file graph of both builds. 21 names, two mentions and
    // 11 declarations in each project.
    const count = { cases: 2, questions: 2 * 5, projects: 2 * 2, sites: 2 * 2 * 34, excluded: { "spy or mock": 2 } };
    expect(baseline).toMatchObject({ total: count, families: { typescript: count } });
    expect(() => checkRecording(directory, baseline)).not.toThrow();

    const [entry] = recorded.suite.cases;
    const steps = entry.steps.filter((step) => step !== entry.steps.findLast(({ op }) => op === "ask"));
    const states = structuredClone(recorded.states);
    Object.values(states)[0].files[2].identifiers.pop();
    const shorter = [
      await write({ cases: [{ ...entry, steps, contract: contract(steps) } as Case] }),
      await write({ states }),
      await write({ suites: files.slice(1) }),
    ];
    for (const other of shorter) {
      expect(() => describeRecording(other)).not.toThrow();
      expect(() => checkPinned(other, baseline)).toThrow(/not the recording that tests\/conform\/baseline.json names/);
    }

    // The manifest of the reviewed recording does not cover for other files.
    fs.copyFileSync(path.join(directory, "manifest.json"), path.join(shorter[1], "manifest.json"));
    expect(() => checkRecording(shorter[1], baseline)).toThrow(/sites.json.gz: missing or changed data/);
  });

  it("is named in Git in the format of these scripts", () => {
    const baseline = readBaseline();
    expect(() => checkBaseline(baseline)).not.toThrow();
    expect(() => checkBaseline({ ...baseline, version: baseline.version + 1 })).toThrow(/make a new recording/);
  });
});
