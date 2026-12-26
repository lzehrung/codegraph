import { afterAll, describe, expect, it } from "vitest";
import { findBreaks } from "../../../scripts/accuracy/shared/breaks.mjs";
import { decodeAnswers, encodeAnswers } from "../../../scripts/accuracy/shared/answers.mjs";
import { collect } from "../../../scripts/accuracy/typescript/collect.mjs";
import { createRenameCheck } from "../../../scripts/accuracy/typescript/rename-check.mjs";
import { scoreView } from "../../../scripts/accuracy/shared/view-scorer.mjs";

type Position = number[];
type Rename = { at: Position; name: string; next: string };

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
    const score = await scoreView(data, probe, checker.check, { addedErrors: checker.addedErrors });
    expect(score.renameCounts).toMatchObject({ exact: 2, falseSafe: 0 });
    expect(score.safe).toBe(2);
    expect(score.breaks).toMatchObject([{ name: "id", at: ["a.ts", 1, 24], errors: [{ file: "a.ts" }] }]);
  });

  it("finds every rename that fails alone, however many are applied together", async () => {
    const failing = new Set(["name3", "name40", "name41"]);
    const renames = Array.from({ length: 90 }, (_, i) => {
      const at = [0, i + 1, 1];
      return { at, name: `name${i}`, next: "fresh", edits: [edit(at, `name${i}`, "fresh")] };
    });
    // Two renames of one place cannot be applied at once, and one edit set is checked once for all its declarations.
    renames.push({ at: [0, 41, 1], name: "name40", next: "fresh", edits: [edit([0, 41, 1], "name40", "fresh")] });
    renames.push({ at: [1, 1, 1], name: "other", next: "fresh", edits: [edit([0, 1, 1], "name0", "x.fresh")] });
    // Not every error says which name it is about, so `name41` has to be found by halving.
    const message = ({ name, next }: Rename) => (name === "name41" ? "Type 'false' is not 'true'." : `No '${next}'.`);
    let fullChecks = 0;
    const breaks = await findBreaks(renames, (group: Rename[], files?: string[]) => {
      if (!files) fullChecks++;
      expect(new Set(group.map(({ next }) => next)).size).toBe(group.length);
      return group
        .filter(({ name }) => failing.has(name))
        .map((rename) => ({ file: "a.ts", message: message(rename) }));
    });
    expect(breaks.map(({ name }: Rename) => name).sort()).toEqual(["name3", "name40", "name40", "name41"]);
    expect(fullChecks).toBeLessThan(6);
  });
});
