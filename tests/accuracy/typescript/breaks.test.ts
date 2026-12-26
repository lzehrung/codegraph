import { afterAll, describe, expect, it } from "vitest";
import { judgeRenames } from "../../../scripts/accuracy/shared/breaks.mjs";
import { decodeAnswers, encodeAnswers } from "../../../scripts/accuracy/shared/answers.mjs";
import { renameOffer } from "../../../scripts/accuracy/shared/engine.mjs";
import { collect } from "../../../scripts/accuracy/typescript/collect.mjs";
import { createRenameCheck } from "../../../scripts/accuracy/typescript/rename-check.mjs";
import { scoreView } from "../../../scripts/accuracy/shared/view-scorer.mjs";

type Position = number[];

const options = { lib: ["esnext"] };
// `Pick` needs the name `id`, and nothing spells it as a reference that a rename could edit.
const texts = new Map([
  ["a.ts", 'export interface Row { id: number; label: string }\nexport type Key = Pick<Row, `${"i"}d`>;\n'],
  ["b.ts", 'import type { Row } from "./a";\nexport const show = (row: Row) => row.id + row.label;\n'],
]);
const data = decodeAnswers(encodeAnswers(collect("breaks", options, texts)));
const checker = createRenameCheck("breaks", options, data, texts);
afterAll(() => checker.dispose());

const edit = (start: Position, before: string, after: string) => {
  return { start, end: [start[0], start[1], start[2] + before.length], before, after };
};

/** Where a name is declared and used, as the compiler lists it. */
function places(name: string): Position[] {
  const found: Position[] = [];
  data.files.forEach((file: string, i: number) => {
    const lines = texts.get(file)!.split("\n");
    lines.forEach((line, row) => {
      for (const { index } of line.matchAll(new RegExp(`(?<!["\\w])${name}\\b`, "g")))
        found.push([i, row + 1, index + 1]);
    });
  });
  return found;
}

describe("renames that break a program", () => {
  it("counts a rename whose edits are the compiler's own, and only that one", async () => {
    const probe = {
      definition: () => null,
      references: () => null,
      declared: () => [],
      rename(at: Position, next: string) {
        const name = ["id", "label"].find((each) => String(places(each)[0]) === String(at));
        return name ? { safe: true, edits: places(name).map((place) => edit(place, name, next)) } : null;
      },
    };
    const score = await scoreView(data, probe, checker.check);
    expect(score.renameCounts).toMatchObject({ exact: 1, falseSafe: 1 });
    expect(score.safe).toBe(2);
    expect(score.breaks).toMatchObject([{ name: "id", at: ["a.ts", 1, 24], errors: [{ file: "a.ts" }] }]);
  });

  it("checks edits blocked only by the candidate-test limit without calling them safe", async () => {
    const limit = {
      reason: "limit_exceeded",
      provenance: { reason: "Candidate test scan exceeded the response limit." },
    };
    const preview = {
      safe: false,
      conflicts: [],
      freshness: { state: "fresh" },
      unsafeSites: [limit],
      omittedCounts: { edits: 0, candidateTests: 2 },
      edits: places("id").map((start) => ({
        file: start[0],
        range: { start, end: [start[0], start[1], start[2] + 2] },
        oldText: "id",
        newText: "codegraphTruthName",
      })),
    };
    const position = (_file: number, at: Position) => at;
    for (const other of [
      { conflicts: [{ reason: "shadowing" }] },
      { unsafeSites: [limit, { reason: "dynamic_access" }] },
      { unsafeSites: [{ ...limit, provenance: { reason: "Reference scan exceeded the requested edit limit." } }] },
      { omittedCounts: { edits: 1, candidateTests: 2 } },
      { omittedCounts: { edits: 0, candidateTests: 0 } },
      { freshness: { state: "stale" } },
    ]) {
      expect(renameOffer({ ...preview, ...other }, position)).toMatchObject({
        safe: false,
        safeApartFromTestLimit: false,
        edits: [],
      });
    }
    const probe = {
      definition: () => null,
      references: () => null,
      rename: (at: Position) => (String(at) === String(places("id")[0]) ? renameOffer(preview, position) : null),
    };
    const score = await scoreView(data, probe, checker.check);
    expect(score.safe).toBe(0);
    expect(score.safeApartFromTestLimit).toMatchObject({ offered: 1, falseSafe: 1 });
    expect(score.renameCounts.falseSafe).toBe(1);
    expect(score.falseSafe).toMatchObject([{ name: "id", safeApartFromTestLimit: true, errorCount: 1 }]);
    expect(score.claims.wrong).toContainEqual([
      places("id")[0],
      "renameApartFromTestLimit",
      null,
      "codegraphTruthName",
    ]);
  });

  it("never acquits two broken requests because they compile together", async () => {
    const source = `type A = { a: number }; type B = { b: number };
type Same = "a" extends keyof A ? ("b" extends keyof B ? 1 : 0) : ("b" extends keyof B ? 0 : 1);
const ok: Same = 1;`;
    const files = new Map([["unit.ts", source]]);
    const answers = collect("paired", options, files);
    const check = createRenameCheck("paired", options, answers, files);
    const requests = ["a", "b"].map((name) => {
      const at = [0, 1, source.indexOf(`${name}:`) + 1];
      const next = `new${name}`;
      return { name, next, at, edits: [edit(at, name, next)] };
    });
    try {
      const alone = await judgeRenames(requests, answers.files, check);
      expect(alone.results).toMatchObject([
        { verdict: "falseSafe", errorCount: 1 },
        { verdict: "falseSafe", errorCount: 1 },
      ]);
      const grouped = await judgeRenames(requests, answers.files, { ...check, large: true });
      expect(grouped.audit).toMatchObject({ checked: 2, missed: 2 });
      expect(grouped.results).toMatchObject(alone.results);
    } finally {
      check.dispose();
    }
  });

  it("rejects silent capture in either direction, also when the compiler would do it", () => {
    const source = "const next = 1;\nfunction f(old: number) { return old + next; }";
    const files = new Map([["unit.ts", source]]);
    const check = createRenameCheck("capture", options, { files: [...files.keys()] }, files);
    const rename = (next: string) => [12, 34].map((column) => edit([0, 2, column], "old", next));
    try {
      expect(check.check([0, 2, 12], "old", "next", rename("next"))).toMatchObject({
        verdict: "falseSafe",
        errorCount: 0,
        rebound: ["unit.ts:2:40"],
      });
      expect(check.check([0, 2, 12], "old", "unit", rename("unit")).verdict).toBe("equivalent");
      expect(
        check.check([0, 1, 7], "next", "old", [edit([0, 1, 7], "next", "old"), edit([0, 2, 40], "next", "old")]),
      ).toMatchObject({
        verdict: "falseSafe",
        errorCount: 0,
        rebound: ["unit.ts:2:40"],
      });
      expect(check.check([0, 2, 12], "old", "unit", []).verdict).toBe("falseSafe");
      expect(check.check([0, 2, 12], "old", "unit", rename("units")).verdict).toBe("falseSafe");
    } finally {
      check.dispose();
    }
  });

  it("does not mistake an unchanged destructuring key for a captured read", () => {
    const source = "const show = ({ user }) => user;";
    const files = new Map([["unit.ts", source]]);
    const check = createRenameCheck("destructure", options, { files: [...files.keys()] }, files);
    const at = [0, 1, source.indexOf("user") + 1];
    const use = [0, 1, source.lastIndexOf("user") + 1];
    const rename = (after: string) =>
      check.check(at, "user", "fresh", [edit(at, "user", after), edit(use, "user", "fresh")]);
    try {
      expect(rename("user: fresh").verdict).toBe("equivalent");
      expect(rename("fresh").verdict).toBe("falseSafe");
    } finally {
      check.dispose();
    }
  });

  it("checks unedited files, and asks for taken, intervening, sibling, star and reserved names", async () => {
    const files = new Map([
      ["a.ts", "export const old = 1, local = 2;\nfunction f(near: number){ return old + near; }"],
      ["b.ts", "export const sibling = 1;"],
      ["c.ts", "export const shared = 1;"],
      ["index.ts", 'export * from "./a"; export * from "./c";'],
      ["use.ts", 'import { shared } from "./index"; shared;'],
    ]);
    const answers = collect("star", options, files);
    const check = createRenameCheck("star", options, answers, files);
    const asked: string[] = [];
    const probe = {
      definition: () => null,
      references: () => null,
      rename(at: Position, next: string) {
        if (String(at) !== "0,1,14") return null;
        asked.push(next);
        return { safe: true, edits: [edit(at, "old", next), edit([0, 2, 34], "old", next)] };
      },
    };
    try {
      const score = await scoreView(answers, probe, check.check, check);
      expect(asked).toEqual(expect.arrayContaining(["local", "near", "sibling", "shared", "class"]));
      expect(score.falseSafe).toContainEqual(
        expect.objectContaining({ next: "shared", rebound: expect.arrayContaining(["use.ts:1:35"]) }),
      );
      expect(score.falseSafe).not.toContainEqual(expect.objectContaining({ next: "sibling" }));
    } finally {
      check.dispose();
    }
  });

  it("attributes failures to single requests and checks a bounded deterministic control sample", async () => {
    const renames = Array.from({ length: 90 }, (_, i) => {
      const at = [0, i + 1, 1];
      return { at, name: `name${i}`, next: `fresh${i}`, edits: [edit(at, `name${i}`, `fresh${i}`)] };
    });
    const failing = new Set(["name3", "name40", "name41"]);
    const checked = new Set<string>();
    const check = (_at: Position, name: string) => {
      checked.add(name);
      return { verdict: failing.has(name) ? "falseSafe" : "equivalent" };
    };
    const checkGroup = (group: typeof renames) => ({
      errors: group.filter(({ name }) => failing.has(name)).map(({ name }) => ({ file: "a.ts", message: name })),
      results: group.map(() => ({ verdict: "equivalent" })),
    });
    const run = () => judgeRenames(renames, ["a.ts"], { check, checkGroup, large: true, controlSize: 40 });
    const score = await run();
    expect(renames.filter((_, i) => score.results[i].verdict === "falseSafe").map(({ name }) => name)).toEqual([
      ...failing,
    ]);
    const first = [...checked].sort();
    expect(first.length).toBeLessThan(renames.length);
    expect(score.audit.checked).toBe(40);
    checked.clear();
    renames.reverse();
    await run();
    expect([...checked].sort()).toEqual(first);
  });
});
