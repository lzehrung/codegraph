import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { annotations, contradictions } from "../../../scripts/accuracy/csharp/cases.mjs";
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
