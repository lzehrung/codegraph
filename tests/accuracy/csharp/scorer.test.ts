import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { annotations, contradictions } from "../../../scripts/accuracy/csharp/cases.mjs";
import { packageSets, withoutFiles } from "../../../scripts/accuracy/csharp/packages.mjs";
import { ANSWERS, CASES, inputSha, projectInput, projects } from "../../../scripts/accuracy/csharp/projects.mjs";
import { ANSWER_LIMIT, decodeAnswers, usesByDeclaration } from "../../../scripts/accuracy/shared/answers.mjs";
import { readPacked } from "../../../scripts/accuracy/shared/files.mjs";
import { textDigest } from "../../../scripts/accuracy/shared/projects.mjs";
import { positionKey } from "../../../scripts/accuracy/shared/scorer.mjs";

const manifest = JSON.parse(readFileSync(path.join(ANSWERS, "manifest.json"), "utf8"));
const inputs = (await projects(undefined, { matrix: false }))
  .filter((project) => "dir" in project && project.dir.startsWith(`${CASES}/`))
  .map(projectInput);

function load(input: (typeof inputs)[number]) {
  const stored = manifest.sets.find((set: { id: string }) => set.id === input.id);
  expect(stored.inputSha256).toBe(inputSha(input));
  const text = readPacked(path.join(ANSWERS, `${input.id}.json.gz`), ANSWER_LIMIT);
  expect(stored.answerSha256).toBe(textDigest(text));
  return decodeAnswers(text);
}

type Answers = {
  files: string[];
  sites: { at: number[]; name: string; role: string; targets: number[][]; alternates: number[][] }[];
  declarations: { at: number[]; optional: number[][]; dropped: number[][] }[];
};

/** `user.cs` uses a type of `kit.cs`, which has a second part in one other file and a base in the next. */
const PARTS: Answers = {
  files: ["user.cs", "kit.cs", "part.cs", "base.cs", "far.cs"],
  sites: [
    { at: [0, 1, 7], name: "User", role: "decl", targets: [[0, 1, 7]], alternates: [] },
    {
      at: [0, 2, 1],
      name: "Kit",
      role: "type",
      targets: [
        [1, 1, 7],
        [2, 1, 7],
      ],
      alternates: [],
    },
    { at: [0, 3, 1], name: "User", role: "type", targets: [[0, 1, 7]], alternates: [] },
    {
      at: [1, 1, 7],
      name: "Kit",
      role: "decl",
      targets: [
        [1, 1, 7],
        [2, 1, 7],
      ],
      alternates: [],
    },
    {
      at: [2, 1, 7],
      name: "Kit",
      role: "decl",
      targets: [
        [1, 1, 7],
        [2, 1, 7],
      ],
      alternates: [],
    },
    { at: [2, 1, 13], name: "Base", role: "type", targets: [[3, 1, 7]], alternates: [] },
    { at: [3, 1, 7], name: "Base", role: "decl", targets: [[3, 1, 7]], alternates: [] },
    { at: [4, 1, 7], name: "Far", role: "decl", targets: [[4, 1, 7]], alternates: [] },
  ],
  declarations: [
    { at: [0, 1, 7], optional: [], dropped: [] },
    { at: [1, 1, 7], optional: [[2, 1, 7]], dropped: [] },
  ],
};

describe("files that play a package", () => {
  it("hides a type with all its parts and with what it needs", () => {
    const sets = packageSets(PARTS, 6).map((set) => [...set].sort());
    expect(sets).toEqual([[1, 2, 3]]);
  });

  it("leaves an outside name where a hidden file had the target", () => {
    const { sites, declarations }: Answers = withoutFiles(PARTS, new Set([1, 2, 3]));
    const targets = Object.fromEntries(sites.map((site) => [`${site.name}:${site.at[1]}`, site.targets]));
    expect(targets).toEqual({ "User:1": [[0, 1, 7]], "Kit:2": [], "User:3": [[0, 1, 7]], "Far:1": [[4, 1, 7]] });
    expect(declarations.map(({ at }) => at)).toEqual([[0, 1, 7]]);
  });
});

describe("independent C# compiler answers", () => {
  it.each(inputs)("agrees with the source annotations in $id", (input) => {
    const data = load(input);
    expect(contradictions(data.sites, annotations(input.sources))).toEqual([]);
  });

  it("keeps overload references disjoint, including a cref", () => {
    const input = inputs.find(({ id }) => id.endsWith("-bindings"))!;
    const marks = annotations(input.sources);
    const data = load(input);
    const uses = usesByDeclaration(data.sites);
    const refList = (id: string) => uses.get(positionKey(marks.places.get(id).at));
    const number = marks.assertions.find(({ kind, label }) => kind === "use" && label === "number")!.at;
    const text = marks.assertions.find(({ kind, label }) => kind === "use" && label === "text")!.at;
    const cref = marks.assertions.find(({ kind }) => kind === "cref")!.at;
    expect(refList("number")).toEqual([number]);
    expect(refList("text")).toEqual([cref, text]);
  });

  it("records both arms and the unchanged spelling that changes binding under DEBUG", () => {
    const input = inputs.find(({ id }) => id.endsWith("-sdk"))!;
    const marks = annotations(input.sources);
    const active = marks.places.get("release").at;
    const inactive = marks.assertions.find(({ label }) => label === "other-symbol-set")!.at;
    const use = marks.assertions.find(({ kind, label }) => kind === "use" && label === "release")!.at;
    const set = manifest.sets.find(({ id }: { id: string }) => id === input.id);
    expect(set.conditionalChanges).toEqual(expect.arrayContaining([active, inactive, use]));
    expect(set.conditionalChanges).not.toContainEqual(marks.places.get("generated").at);
  });
});
