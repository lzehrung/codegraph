import { expect, it } from "vitest";
import { loadAnswers, readManifest, verify } from "../../../scripts/accuracy/zig/answers.mjs";
import { projectInput, projects } from "../../../scripts/accuracy/zig/projects.mjs";
import { mutants } from "../../../scripts/accuracy/zig/prove-gate.mjs";

const manifest = readManifest();
const row = manifest.sets.find(({ id }: { id: string }) => id === "handwritten");
const [project] = await projects("-", "handwritten");
const input = projectInput(project);
const data = await loadAnswers(manifest, row, input, undefined);

it("keeps a typed call, a capture, and a dependent call separate", () => {
  expect(verify(input, data)).toEqual([]);
  const wanted = data.sites.filter(({ name }) => name === "measure");
  const unresolved = wanted.filter(({ unknown }) => unknown);
  expect(unresolved).toHaveLength(1);
  expect(unresolved[0].reason).toBe("anytype-receiver-context");
  expect(unresolved[0].targets).toEqual([]);
});

it.each(Object.entries(mutants(data)))("rejects planted mistake: %s", (_, wrong) => {
  expect(verify(input, wrong)).toHaveLength(1);
});

it("does not silently serve old definitions after a changed import", async () => {
  const files = { ...input.files, "main.zig": input.files["main.zig"].replace('"lib.zig"', '"elsewhere.zig"') };
  await expect(loadAnswers(manifest, row, { ...input, files }, undefined)).rejects.toThrow(
    "Source changed for handwritten",
  );
});
