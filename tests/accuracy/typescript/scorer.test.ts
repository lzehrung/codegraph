import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { decodeAnswers, encodeAnswers } from "../../../scripts/accuracy/shared/answers.mjs";
import { positionKey } from "../../../scripts/accuracy/shared/scorer.mjs";
import { scoreView } from "../../../scripts/accuracy/shared/view-scorer.mjs";
import { collect } from "../../../scripts/accuracy/typescript/collect.mjs";
import { createRenameCheck } from "../../../scripts/accuracy/typescript/rename-check.mjs";

type Position = number[];
type Site = { at: Position; targets: Position[]; alternates: Position[]; reason?: string; role: string };

const root = fileURLToPath(new URL("cases/navigation/", import.meta.url));
const files = ["index.ts", "shapes.ts", "use.ts"];
const texts = new Map(files.map((file) => [file, readFileSync(root + file, "utf8").replaceAll("\r\n", "\n")]));

/** The position of `token` at or after `snippet` in the first line that has it. */
function at(file: string, snippet: string, token = snippet): Position {
  const lines = texts.get(file)!.split("\n");
  const line = lines.findIndex((text) => text.includes(snippet));
  if (line < 0) throw new Error(`No line with ${snippet} in ${file}.`);
  return [files.indexOf(file), line + 1, lines[line].indexOf(token, lines[line].indexOf(snippet)) + 1];
}

const collected = collect("navigation", {}, texts);
const data = decodeAnswers(encodeAnswers(collected));
const sites = new Map<string, Site>(data.sites.map((site: Site) => [positionKey(site.at), site]));
const site = (p: Position) => sites.get(positionKey(p))!;

const shapeArea = at("shapes.ts", "area(): number;", "area");
const circleArea = at("shapes.ts", "  area(): number {", "area");
const fieldArea = [1, circleArea[1] + 7, circleArea[2]];
const format = at("shapes.ts", "function format", "format");
const circle = at("shapes.ts", "class Circle", "Circle");
const calls = "return shape.area() + circle.area() + field.area()";
const shapeCall = at("use.ts", calls, "area");
const circleCall = at("use.ts", "circle.area()", "area");
const fieldCall = at("use.ts", "field.area()", "area");
const anyCall = at("use.ts", "missing.area()", "area");
const mapCall = at("use.ts", "[1].map", "map");
const roundNew = at("use.ts", "new Round", "Round");
const roundImport = at("use.ts", "Round }", "Round");

const checker = createRenameCheck("navigation", {}, data, texts);
afterAll(() => checker.dispose());

function edit(start: Position, before: string, after: string) {
  return { start, end: [start[0], start[1], start[2] + before.length], before, after };
}

describe("TypeScript compiler answer scorer", () => {
  it("gives the compiler's targets, keeps a same-named decoy apart, and marks what it cannot know", () => {
    expect(site(shapeCall).targets).toEqual([shapeArea]);
    expect(site(circleCall).targets).toEqual([circleArea]);
    expect(site(fieldCall).targets).toEqual([fieldArea]);
    expect(site(anyCall)).toMatchObject({ targets: [], reason: "any-receiver", unknown: true });
    expect(site(mapCall)).toMatchObject({ targets: [], reason: "builtin" });
    // An imported alias reaches the class; the import binding is also accepted.
    expect(site(roundNew).targets).toContainEqual(circle);
    expect(site(roundNew).alternates).toContainEqual(roundImport);
    // Overloads are one symbol with several correct targets.
    expect(site(at("use.ts", "format(options.label)", "format")).targets).toHaveLength(3);
    // A shorthand key is a use of the value of that name.
    expect(site(at("use.ts", "{ radius, ", "radius")).targets).toEqual([at("use.ts", "const radius", "radius")]);
    // A rename of an interface member must include its implementation, never the decoy.
    const interfaceMember = data.declarations.find(
      (d: { at: Position }) => positionKey(d.at) === positionKey(shapeArea),
    );
    expect(interfaceMember.renameAdded ?? []).toEqual([]);
    expect(interfaceMember.optional).toEqual(expect.arrayContaining([circleArea, circleCall]));
    expect(interfaceMember.optional).not.toContainEqual(fieldArea);
  });

  it("accepts the compiler's reference position inside a quoted key, never that of a different object", () => {
    const source = 'const a = { "x": 1 }; a.x++;\nconst b = { ["x"]: [] }; b.x[0] = 2;';
    const answers = decodeAnswers(encodeAnswers(collect("keys", { checkJs: true }, new Map([["main.js", source]]))));
    const keys = answers.sites.filter(({ name }: { name: string }) => name === "x");
    expect(keys.map(({ targets }: Site) => targets)).toEqual([
      [
        [0, 1, 13],
        [0, 1, 14],
      ],
      [
        [0, 2, 13],
        [0, 2, 14],
        [0, 2, 15],
      ],
    ]);
  });

  it("compares the list of a whole module with every name for it, and leaves its paths open", async () => {
    const texts = new Map([
      ["lib.ts", "export const one = 1;\n"],
      ["use.ts", 'import * as lib from "./lib";\nlib.one;\n'],
    ]);
    const names = decodeAnswers(encodeAnswers(collect("names", {}, texts)));
    const [alias, use, member, address] = [
      [1, 1, 13],
      [1, 2, 1],
      [1, 2, 5],
      [1, 1, 23],
    ];
    const score = async (listed: Position[]) => {
      const probe = {
        definition: async () => null,
        references: async (asked: Position) =>
          positionKey(asked) === positionKey(alias) ? { target: [0, 1, 1], complete: true, sites: listed } : null,
        rename: async () => null,
      };
      const verdict = async () => ({ verdict: "unknown", why: "not asked" });
      return (await scoreView(names, probe, verdict, { renamed: () => null })).refCounts;
    };
    expect(await score([alias, address, use])).toMatchObject({ complete: 1, falseComplete: 0, unknownSites: 1 });
    expect(await score([alias, address])).toMatchObject({ complete: 1, falseComplete: 1 });
    expect(await score([alias, use, member])).toMatchObject({ complete: 1, falseComplete: 1 });
  });

  it("judges a differing rename by its effect", () => {
    const next = "Renamed";
    const specifier = at("index.ts", "format }", "format");
    const imported = at("use.ts", "format, Round", "format");
    const call = at("use.ts", "format(options.label)", "format");
    const declarations = [format, [1, format[1] + 1, format[2]], [1, format[1] + 2, format[2]]];
    const through = [...declarations, specifier, imported, call].map((p) => edit(p, "format", next));
    // Renaming through the re-export is not the compiler's edit set, but keeps every binding.
    expect(checker.check(format, "format", next, through).verdict).toBe("equivalent");

    const missed = checker.check(format, "format", next, through.slice(0, -1));
    expect(missed).toMatchObject({ verdict: "falseSafe", rebound: ["use.ts:15:1"] });
    expect(missed.errorCount).toBeGreaterThan(0);

    const decoy = [shapeArea, circleArea, shapeCall, circleCall, fieldArea].map((p) => edit(p, "area", next));
    expect(checker.check(circleArea, "area", next, decoy)).toMatchObject({
      verdict: "falseSafe",
      unrelated: [`shapes.ts:${fieldArea[1]}:${fieldArea[2]}`],
    });

    // Renaming the value must keep the object's property name, even when
    // every reader of the property is renamed along with it.
    const radius = at("use.ts", "const radius", "radius");
    const shorthand = at("use.ts", "{ radius, ", "radius");
    const read = at("use.ts", "options.radius", "radius");
    const keyed = [radius, shorthand, read].map((p) => edit(p, "radius", next));
    expect(checker.check(radius, "radius", next, keyed)).toMatchObject({
      verdict: "falseSafe",
      renamedKeys: [`use.ts:${shorthand[1]}:${shorthand[2]}`],
    });

    // A function type's parameter name is documentation: renaming it too is
    // harmless, missing the real use is not.
    const stream = at("use.ts", "function watch(stream", "stream");
    const label = at("use.ts", "done: (stream", "stream");
    const used = at("use.ts", "done(stream.length)", "stream");
    const extended = [stream, label, used].map((p) => edit(p, "stream", next));
    expect(checker.check(stream, "stream", next, extended).verdict).toBe("equivalent");
    expect(checker.check(stream, "stream", next, extended.slice(0, 2)).verdict).toBe("falseSafe");
  });

  it("separates wrong claims from unknown ones and finds false completeness and safety", async () => {
    const overrides = new Map([
      [positionKey(circleCall), fieldArea],
      [positionKey(mapCall), fieldArea],
      [positionKey(anyCall), fieldArea],
      [positionKey(shapeCall), null],
      [positionKey(roundNew), roundImport],
    ]);
    const probe = {
      definition: (p: Position) => {
        const override = overrides.get(positionKey(p));
        if (override !== undefined) return override;
        return site(p).targets[0] ?? null;
      },
      references: (p: Position) => {
        if (positionKey(p) === positionKey(circleArea)) return { target: p, complete: true, sites: [fieldCall] };
        return { target: p, complete: false, sites: [] };
      },
      rename: (p: Position, next: string) => {
        if (positionKey(p) === positionKey(fieldArea)) {
          return { safe: true, edits: [fieldArea, fieldCall].map((target) => edit(target, "area", next)) };
        }
        if (positionKey(p) === positionKey(circleArea)) {
          return { safe: true, edits: [edit(circleArea, "area", next)] };
        }
        return null;
      },
    };
    const score = await scoreView(data, probe, checker.check);
    expect(score.counts).toMatchObject({ wrong: 1, claimsNonProject: 1, claimsUnknown: 1, missing: 1 });
    expect(score.wrong).toMatchObject([
      { name: "map", result: "claimsNonProject", expected: "builtin" },
      { name: "area", result: "wrong", actual: ["shapes.ts", fieldArea[1], fieldArea[2]] },
    ]);
    expect(score.conventions.binding).toBe(1);
    expect(score.falseComplete).toMatchObject([
      {
        name: "area",
        missing: [["use.ts", circleCall[1], circleCall[2]]],
        extra: [["use.ts", fieldCall[1], fieldCall[2]]],
      },
    ]);
    // A byte-exact rename is not proof for the untyped missing.area() call.
    expect(score.renameCounts).toMatchObject({ unknown: 1, falseSafe: 1 });
    expect(score.unknownReasons).toMatchObject({ "any-receiver": 1 });
    // The interface goes unimplemented and the typed call breaks.
    expect(score.falseSafe).toMatchObject([{ name: "area", errorCount: 2 }]);
  });
});
