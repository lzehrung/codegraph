import { expect, it } from "vitest";
import { loadAnswers, readManifest, verify } from "../../../scripts/accuracy/scss/answers.mjs";
import { lists, mutants } from "../../../scripts/accuracy/scss/prove-gate.mjs";
import { projectInput, projects } from "../../../scripts/accuracy/scss/projects.mjs";

const manifest = readManifest();
const row = manifest.sets.find(({ id }: { id: string }) => id === "handwritten");
const input = projectInput(projects("-", "handwritten")[0]);
const data = await loadAnswers(manifest, row, input, undefined);

it("binds the named argument, prefixed module member, placeholder and CSS Module export without their decoys", () => {
  expect(verify(input, data)).toEqual([]);
  const consumerFile = data.files.indexOf("view.tsx");
  const consumers = data.sites.filter(({ at, role }) => at[0] === consumerFile && role === "css-consumer");
  expect(consumers.map(({ name, targets }) => [name, targets.length])).toEqual([
    ["card", 1],
    ["button", 1],
    ["external", 0],
  ]);
});

it.each(Object.entries(mutants(data)))("rejects a planted %s error", (_, wrong) => {
  expect(verify(input, wrong)).toHaveLength(1);
});

it("does not call a CSS Module list complete when it omits a consumer", async () => {
  expect(await lists(data, false)).toEqual([]);
  const [found] = await lists(data, true);
  expect(found.missing).toEqual([["view.tsx", 2, 50]]);
  expect(found.extra).toEqual([]);
});

it("rejects cached bindings after a namespace or selector source changes", async () => {
  const files = { ...input.files, "main.scss": input.files["main.scss"].replace("'api'", "'other'") };
  await expect(loadAnswers(manifest, row, { ...input, files }, undefined)).rejects.toThrow("Source changed");
});
