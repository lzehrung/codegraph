import { expect, it } from "vitest";
import { allRustPrograms, checkRust } from "../../../scripts/accuracy/combos/rust.mjs";
import { loadAnswers, readManifest } from "../../../scripts/accuracy/rust/answers.mjs";
import { BREAKS, brokenAnswers, contradictions, sourceMarks } from "../../../scripts/accuracy/rust/cases.mjs";
import { projectInput, projects } from "../../../scripts/accuracy/rust/projects.mjs";
import { usesByDeclaration } from "../../../scripts/accuracy/shared/answers.mjs";
import { positionKey } from "../../../scripts/accuracy/shared/scorer.mjs";

const manifest = readManifest();
const project = (await projects(undefined, { includeMatrix: false })).find(({ id }) => id === "handwritten")!;
const input = projectInput(project);
const fixture = manifest.sets.find(({ id }) => id === "handwritten");
if (!fixture?.file) throw new Error("CI requires the handwritten Rust answers to be checked in.");
const data = await loadAnswers(manifest, fixture, input);
const marks = sourceMarks(input, data.files);

it("rejects stale answers before serving them for changed source", async () => {
  const file = "app/src/lib.rs";
  const changed = { ...input, files: { ...input.files, [file]: `${input.files[file]}\npub fn added() {}\n` } };
  await expect(loadAnswers(manifest, fixture, changed)).rejects.toThrow("Source changed for handwritten");
});

it("agrees with independently annotated uses and keeps shadowed references disjoint", () => {
  expect(contradictions(data, marks)).toEqual([]);
  expect(marks.assertions.length).toBeGreaterThanOrEqual(40);
  const uses = usesByDeclaration(data.sites);
  const local = uses.get(positionKey(marks.anchors.get("local")));
  const shadow = uses.get(positionKey(marks.anchors.get("shadow")));
  expect(local).toEqual(marks.assertions.filter(({ label }) => label === "local").map(({ at }) => at));
  expect(shadow).toEqual(marks.assertions.filter(({ label }) => label === "shadow").map(({ at }) => at));
});

it("includes formatting values and widths but not a same-named explicit argument", () => {
  const uses = usesByDeclaration(data.sites);
  for (const label of ["shown", "formatWidth"]) {
    const expected = marks.assertions.filter((mark) => mark.label === label).map(({ at }) => at);
    expect(uses.get(positionKey(marks.anchors.get(label)))).toEqual(expected);
  }
});

it.each(Object.entries(BREAKS))("rejects a broken binding: %s", (_, change) => {
  expect(contradictions(brokenAnswers(data, marks, change), marks)).toHaveLength(1);
});

it("does not allow one combination to cover for a missing one", () => {
  const [first, ...others] = allRustPrograms();
  expect(() => checkRust(others)).toThrow(first.id);
  expect(() => checkRust([first, ...others, first])).toThrow(/repeated forms/);
});
