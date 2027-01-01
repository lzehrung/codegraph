import { expect, it } from "vitest";
import { loadAnswers, readManifest, verify } from "../../../scripts/accuracy/php/answers.mjs";
import { mutants, proveLists } from "../../../scripts/accuracy/php/prove-gate.mjs";
import { projectInput, projects } from "../../../scripts/accuracy/php/projects.mjs";

const input = projectInput(projects("-", "handwritten")[0]);
const manifest = readManifest();
const row = manifest.sets.find(({ id }: { id: string }) => id === input.id);
const data = await loadAnswers(manifest, row, input, undefined);

it("distinguishes the written interface, observed override, dynamic member and named argument", () => {
  expect(verify(input, data)).toEqual([]);
});

it.each(Object.entries(mutants(data)))("rejects %s", (_, mutant) => {
  expect(verify(input, mutant)).toHaveLength(1);
});

it("counts the missing interface use and separates observed-only certainty", async () => {
  const correct = await proveLists(data, false);
  const incomplete = await proveLists(data, true);
  expect(correct.wrong).toEqual([]);
  expect(correct.refCounts.falseComplete).toBe(0);
  expect(incomplete.falseComplete.map(({ name }) => name)).toEqual(["read"]);
  expect(incomplete.counts.certainByLuck).toBe(3);
});

it("marks another class's method wrong and a refusal missing for an inferred receiver", async () => {
  const wrong = await proveLists(data, false, "wrong");
  const missing = await proveLists(data, false, "missing");
  expect(wrong.wrong.map(({ name }) => name)).toEqual(["read"]);
  expect(missing.counts.missing).toBe(1);
});

it("rejects stored compiler answers after a change to the source", async () => {
  const files = { ...input.files, "main.php": input.files["main.php"].replace("new Row", "new Other") };
  await expect(loadAnswers(manifest, row, { ...input, files }, undefined)).rejects.toThrow("Source changed");
});
