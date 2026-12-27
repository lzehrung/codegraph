import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { prepareView } from "../../../scripts/accuracy/go/scorer.mjs";
import { parseAnswer, readAnswer, sourceFiles } from "../../../scripts/accuracy/go/schema.mjs";
import { textDigest } from "../../../scripts/accuracy/shared/projects.mjs";
import { positionKey } from "../../../scripts/accuracy/shared/scorer.mjs";

type Position = [file: number, line: number, column: number];

function at(line: number, column = 1): Position {
  return [0, line, column];
}

function edit(start: Position, before: string, after: string) {
  const end = at(start[1], start[2] + before.length);
  return { start, end, before, after };
}

describe("Go compiler answer scorer", () => {
  it("refuses a different well-formed answer for the very same sources and build", () => {
    const project = fileURLToPath(new URL("cases/relations/", import.meta.url));
    const archive = new URL("answers/accuracy-go-cases-relations.default.json.gz", import.meta.url);
    const original = gunzipSync(readFileSync(archive)).toString("utf8");
    const altered = JSON.parse(original);
    altered.production.sites.find((site: { n: string; r: string }) => site.r === "use" && site.n === "Active").t = [
      2, 8, 2,
    ];
    const files = sourceFiles(project);
    const variant = { tags: "", answerSha256: textDigest(original) };
    const other = JSON.stringify(altered);
    expect(parseAnswer(other, files, []).production.files).toEqual([0, 2]);
    expect(() => readAnswer(other, files, variant)).toThrow(/manifest/);
    expect(readAnswer(original, files, variant).production.files).toEqual([0, 2]);
  });
  it.each([
    ["TestValue", "TestCodegraphTruthName"],
    ["Benchmark", "BenchmarkCodegraphTruthName"],
    ["Testify", "CodegraphTruthName"],
    ["value", "codegraphTruthName"],
  ])("proposes a name for %s that the test runner treats alike", async (name, expected) => {
    const site = at(1);
    const view = { files: [0], sites: [{ p: site, n: name, r: "def", t: site }], imports: [], implements: [] };
    const proposed: string[] = [];
    const observed = {
      definition: () => site,
      references: (p: Position) => ({ target: p, complete: true, sites: [] }),
      rename(p: Position, next: string) {
        proposed.push(next);
        return { safe: true, edits: [edit(p, name, next)] };
      },
    };
    await prepareView({ files: ["fixture_test.go"] }, view, observed);
    expect(proposed[0]).toMatch(new RegExp(`^${expected}(?:_[\\d_]+)?$`));
  });

  it("distinguishes shared wrong answers from exact answers and detects incomplete claims and extra edits", async () => {
    const value = at(1, 6);
    const decoy = at(2, 6);
    const call = at(3);
    const wrong = at(4);
    const missing = at(5);
    const external = at(6);
    const builtin = at(7);
    const files = ["fixture.go"];
    const view = {
      files: [0],
      sites: [
        { p: value, n: "Value", r: "def", t: value },
        { p: decoy, n: "Value", r: "def", t: decoy },
        { p: call, n: "Value", r: "use", t: value },
        { p: wrong, n: "Value", r: "use", t: value },
        { p: missing, n: "Value", r: "use", t: value },
        { p: external, n: "Value", r: "qualified", x: "external-package" },
        { p: builtin, n: "len", r: "use", x: "builtin" },
      ],
      imports: [],
      implements: [],
    };
    const matches = new Map([
      [positionKey(value), value],
      [positionKey(decoy), decoy],
      [positionKey(call), value],
      [positionKey(wrong), decoy],
      [positionKey(external), decoy],
    ]);
    const observed = {
      definition: (p: Position) => matches.get(positionKey(p)) ?? null,
      references: (p: Position) => ({ target: p, complete: p[1] === value[1], sites: [call, external] }),
      rename: (p: Position, next: string) => ({
        safe: p[1] === value[1],
        edits: [edit(value, "Value", next), edit(call, "Value", next), edit(decoy, "Value", next)],
      }),
    };
    const finish = await prepareView({ files }, view, observed);
    const score = await finish();
    expect(score.counts).toEqual({ right: 3, wrong: 1, missing: 1, refusesCorrectly: 1, claimsNonProject: 1 });
    expect(score.wrong).toMatchObject([
      { at: ["fixture.go", 4, 1], expected: ["fixture.go", 1, 6], actual: ["fixture.go", 2, 6], result: "wrong" },
      { at: ["fixture.go", 6, 1], expected: "external-package", result: "claimsNonProject" },
    ]);
    expect(score.falseComplete).toMatchObject([
      {
        at: ["fixture.go", 1, 6],
        missing: [
          ["fixture.go", 4, 1],
          ["fixture.go", 5, 1],
        ],
        extra: [["fixture.go", 6, 1]],
      },
    ]);
    expect(score.refCounts).toMatchObject({ complete: 1, partial: 1, falseComplete: 1 });
    expect(score.wrongPartial).toMatchObject([
      {
        at: ["fixture.go", 2, 6],
        missing: [],
        extra: [
          ["fixture.go", 3, 1],
          ["fixture.go", 6, 1],
        ],
      },
    ]);
    expect(score.refCounts.wrongPartialSites).toBe(2);
    expect(score.falseSafe).toMatchObject([
      {
        at: ["fixture.go", 1, 6],
        missing: [
          ["fixture.go", 4, 1],
          ["fixture.go", 5, 1],
        ],
        extra: [
          [
            ["fixture.go", 2, 6],
            ["fixture.go", 2, 11],
          ],
        ],
      },
    ]);
    expect(score.renameCounts).toMatchObject({ exact: 0, refused: 1, falseSafe: 1 });
  });

  it.each(["default", "alternate"])("preserves compiler roles and the %s build and test views", (variant) => {
    const project = fileURLToPath(new URL("cases/relations/", import.meta.url));
    const archive = new URL(`answers/accuracy-go-cases-relations.${variant}.json.gz`, import.meta.url);
    const tags = variant === "default" ? [] : [variant];
    const data = parseAnswer(gunzipSync(readFileSync(archive)).toString("utf8"), sourceFiles(project), tags);
    expect(data.files).toEqual([`${variant}.go`, "external_test.go", "forms.go", "forms_test.go"]);
    expect(data.production.files).toEqual([0, 2]);
    expect(data.tests.files).toEqual([0, 1, 2, 3]);
    expect(data.production.sites).toContainEqual({ p: [2, 27, 23], n: "Active", r: "use", t: [0, 5, 7] });
    expect(data.production.sites).toContainEqual({ p: [2, 17, 45], n: "Count", r: "key", t: [2, 8, 2] });
    expect(data.production.sites).toContainEqual({
      p: [2, 25, 23],
      n: "Count",
      r: "selector",
      t: [2, 8, 2],
      s: {
        kind: "field",
        index: [0, 0, 0],
        embedded: [
          [2, 14, 20],
          [2, 13, 22],
        ],
        indirect: true,
      },
    });
    expect(data.production.sites.filter(({ p }: { p: Position }) => p[0] === 2 && p[1] === 8)).toEqual([
      { p: [2, 8, 2], n: "Count", r: "def", t: [2, 8, 2] },
      { p: [2, 8, 8], n: "int", r: "use", x: "builtin" },
    ]);
    expect(data.production.switches).toEqual([
      [
        [2, 24, 2],
        [2, 23, 9],
      ],
      [
        [2, 26, 2],
        [2, 23, 9],
      ],
      [
        [2, 28, 2],
        [2, 23, 9],
      ],
    ]);
    expect(data.production.implements).toContainEqual({
      concrete: [2, 7, 6],
      interface: [2, 5, 6],
      mode: "pointer",
      methods: [
        [
          [2, 11, 17],
          [2, 5, 24],
        ],
      ],
    });
    expect(data.production.implements).toContainEqual({
      concrete: [2, 14, 6],
      interface: [2, 5, 6],
      mode: "both",
      methods: [
        [
          [2, 11, 17],
          [2, 5, 24],
        ],
      ],
    });
  });
});
