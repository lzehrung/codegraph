import { describe, expect, it } from "vitest";
import { scoreView } from "../../scripts/accuracy/shared/view-scorer.mjs";
import { compareClaims } from "../../scripts/accuracy/shared/gate.mjs";

const [value, first, second, decoy, nowhere] = [1, 2, 3, 4, 999].map((line) => [0, line, 1]);
const data = {
  files: ["unit.py"],
  sites: [value, first, second, decoy].map((at) => ({
    at,
    name: "value",
    role: at === value || at === decoy ? "decl" : "use",
    targets: [at === decoy ? decoy : value],
    alternates: [],
  })),
};

async function run(good: number[], bad: number[], sites: number[][], dropped: number[][] = []) {
  const score = await scoreView(
    { ...data, declarations: [{ at: value, dropped }] },
    {
      definition(at: number[]) {
        if (at === good) return value;
        if (at === bad) return decoy;
        return null;
      },
      references: () => ({ target: value, complete: false, sites }),
      rename: () => null,
    },
    () => {
      throw new Error("No previews");
    },
  );
  return { reports: [{ project: "sample", ...score }] };
}

describe("per-claim gate", () => {
  it("allows omissions but rejects a decoy or a nonexistent partial site", async () => {
    const before = await run(first, second, [first]);
    expect(before.reports[0].wrongPartial).toEqual([]);
    const after = await run(first, second, [first, decoy, nowhere]);
    expect(after.reports[0].wrongPartial).toMatchObject([
      {
        missing: [],
        extra: [
          ["unit.py", 4, 1],
          ["unit.py", 999, 1],
        ],
      },
    ]);
    expect(compareClaims(before, after)).toMatchObject([
      { kind: "gainedWrong", question: "partialSite", site: ["unit.py", 4, 1] },
      { kind: "gainedWrong", question: "partialSite", site: ["unit.py", 999, 1] },
    ]);
  });

  it("neither wins nor loses a use that the compiler's own list leaves out", async () => {
    const both = await run(first, second, [first, second], [second]);
    const required = await run(first, second, [first], [second]);
    expect(both.reports[0].wrongPartial).toEqual([]);
    expect(compareClaims(both, required)).toEqual([]);
    expect(compareClaims(required, both)).toEqual([]);
    const other = await run(first, second, [second], [second]);
    expect(compareClaims(both, other)).toMatchObject([
      { kind: "lostRight", question: "reference", site: ["unit.py", 2, 1] },
    ]);
  });

  it("takes one reason for several places, and only for those", async () => {
    const before = await run(first, second, [first]);
    const after = await run(second, first, [first]);
    const lost = { kind: "lostRight", project: "sample", question: "definition", reason: "Reviewed fixture" };
    const all = compareClaims(before, after);
    expect(all).toMatchObject([
      { kind: "lostRight", at: ["unit.py", 2, 1] },
      { kind: "gainedWrong", at: ["unit.py", 2, 1] },
    ]);
    expect(compareClaims(before, after, [{ ...lost, places: { "unit.py": "9:1 2:1" } }])).toEqual([all[1]]);
    expect(compareClaims(before, after, [{ ...lost, places: { "unit.py": "9:1 3:1" } }])).toEqual(all);
    expect(compareClaims(before, after, [{ ...lost, places: { "other.py": "2:1" } }])).toEqual(all);
  });

  it("reports the loss and new error when wins elsewhere leave totals unchanged", async () => {
    const before = await run(first, second, [first]);
    const after = await run(second, first, [second]);
    expect(after.reports[0].counts).toEqual(before.reports[0].counts);
    const changes = compareClaims(before, after);
    expect(changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "lostRight", question: "definition", at: ["unit.py", 2, 1] }),
        expect.objectContaining({ kind: "gainedWrong", question: "definition", at: ["unit.py", 2, 1] }),
        expect.objectContaining({ kind: "lostRight", question: "reference", site: ["unit.py", 2, 1] }),
      ]),
    );
    expect(() => compareClaims(before, after, [{ ...changes[0], reason: "   " }])).toThrow(/reason/);
    expect(
      compareClaims(
        before,
        after,
        changes.map((change: object) => ({ ...change, reason: "Reviewed fixture" })),
      ),
    ).toEqual([]);
    expect(compareClaims(before, { reports: [] })).toContainEqual(
      expect.objectContaining({ kind: "lostRight", question: "definition" }),
    );
  });
});
