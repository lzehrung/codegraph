import { expect, it } from "vitest";
import { cppPlaces } from "../../../scripts/accuracy/combos/cpp-places.mjs";
import { loadAnswers, readManifest } from "../../../scripts/accuracy/cpp/answers.mjs";
import { contradictions, marks } from "../../../scripts/accuracy/cpp/marks.mjs";
import { projects, projectInput } from "../../../scripts/accuracy/cpp/projects.mjs";
import { mutants } from "../../../scripts/accuracy/cpp/prove-gate.mjs";
import { overrideCheck } from "../../../scripts/accuracy/cpp/views.mjs";
import { positionKey } from "../../../scripts/accuracy/shared/scorer.mjs";

const manifest = readManifest();
const set = manifest.sets.find(({ id }: { id: string }) => id === "handwritten");
const [project] = await projects("-", "handwritten");
const input = projectInput(project);
const data = await loadAnswers(manifest, set, input, undefined);
const marked = marks(input.files, data.files);

it("binds the annotated source, including the written argument of a macro and both readings of a header", () => {
  expect(contradictions(data, marked)).toEqual([]);
  expect(marked.assertions.length).toBeGreaterThan(20);
  expect(data.disagreements).toHaveLength(1);
  expect(data.disagreements[0][0]).toEqual(marked.assertions.find(({ names }) => names.length === 2)?.at);
});

it("includes the C definition and prototype in the same symbol, but keeps an override distinct", () => {
  const at = (label: string) => marked.anchors.get(label);
  const record = (label: string) =>
    data.declarations.find(({ at: place }: { at: number[] }) => positionKey(place) === positionKey(at(label)));
  expect(record("cPrototype")?.linked).toEqual([at("cDefinition")]);
  expect(record("forward")?.linked).toEqual([at("tag")]);
  expect(record("runDecl")?.linked).toEqual([at("runDef")]);
  expect(record("runDecl")?.linked).not.toContainEqual(at("baseRun"));
  expect(data.relations).toContainEqual(["override", [at("runDef"), at("runDecl")], [at("baseRun")]]);
  expect(data.relations).toContainEqual(["specialization", [at("boxInt")], [at("box")]]);
});

it("does not merge separate executables' definitions just because they share an external name", () => {
  const uses = marked.assertions.filter(({ names }) => names[0].startsWith("external"));
  expect(uses).toHaveLength(2);
  for (const use of uses) {
    const site = data.sites.find(({ at }: { at: number[] }) => positionKey(at) === positionKey(use.at));
    expect(site?.targets).toEqual([marked.anchors.get(use.names[0])]);
  }
});

it("rejects edits that would silently lose a compiler-proven override", () => {
  const breaksOverride = overrideCheck(data.relations);
  const edits = ["runDecl", "runDef", "baseRun"].map((label) => ({
    start: marked.anchors.get(label),
    after: "renamed",
  }));
  expect(breaksOverride(edits.slice(0, 2))).toBe(true);
  expect(breaksOverride(edits)).toBe(false);
});

it("rejects stale answers instead of reusing them for modified text", async () => {
  const files = { ...input.files, "api.c": `${input.files["api.c"]}\nint added;\n` };
  await expect(loadAnswers(manifest, set, { ...input, files }, undefined)).rejects.toThrow(
    "Source changed for handwritten",
  );
});

it.each(Object.entries(mutants(data, marked)))("detects a planted error: %s", (_, changed) => {
  expect(contradictions(changed, marked)).toHaveLength(1);
});

it("keeps all the acquisition forms in the compiler cache manifest", () => {
  const forms = [...cppPlaces()];
  expect(
    manifest.sets.filter(({ id }: { id: string }) => id.startsWith("program-")).map(({ id }: { id: string }) => id),
  ).toEqual(forms.map(({ id }) => id).sort());
  const base = forms.find(({ id }) => id === "program-cpp-basePointer");
  const { anchors, assertions } = marks(base?.files, ["main.cpp", "row.hpp"]);
  expect(assertions.map(({ names }) => names)).toEqual(Array.from({ length: 10 }, () => ["base"]));
  expect(anchors.get("base")).not.toEqual(anchors.get("answer"));
});
