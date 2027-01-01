import { expect, it } from "vitest";
import { loadAnswers, readManifest, verify } from "../../../scripts/accuracy/zig/answers.mjs";
import { projectInput, projects } from "../../../scripts/accuracy/zig/projects.mjs";
import { mutants } from "../../../scripts/accuracy/zig/prove-gate.mjs";
import { usesByDeclaration } from "../../../scripts/accuracy/shared/answers.mjs";
import { positionKey } from "../../../scripts/accuracy/shared/scorer.mjs";
import { scoreView } from "../../../scripts/accuracy/shared/view-scorer.mjs";

const manifest = readManifest();
const row = manifest.sets.find(({ id }: { id: string }) => id === "handwritten");
const [project] = await projects("-", "handwritten");
const input = projectInput(project);
const data = await loadAnswers(manifest, row, input, undefined);

it("keeps a typed call, a capture, and a dependent call separate", () => {
  expect(verify(input, data)).toEqual([]);
  const wanted = data.sites.filter(({ name }) => name === "measure");
  const unresolved = wanted.filter((site) => site.unknown);
  expect(unresolved).toHaveLength(1);
  expect(unresolved[0].reason).toBe("anytype-receiver-context");
  expect(unresolved[0].targets).toEqual([]);
});

it("keeps the named underscore field but excludes the discard", () => {
  const file = data.files.indexOf("primitive.zig");
  const sites = data.sites.filter((site) => site.at[0] === file);
  const underscores = sites.filter((site) => site.name === "_");
  const lines = input.files["primitive.zig"].split("\n");
  const written = (text: string) => lines.findIndex((line: string) => line.trimStart().startsWith(text)) + 1;

  expect(underscores.map(({ at }) => at[1])).toEqual([
    written("_: usize"),
    written("._ = 2"),
    written("if (box.true"),
  ]);
  expect(underscores[0].declares).toBe(true);
  expect(sites.find((site) => site.name === "@sizeOf")?.role).toBe("builtin");
});

it.each(Object.entries(mutants(data)))("rejects planted mistake: %s", (_, wrong) => {
  expect(verify(input, wrong)).toHaveLength(1);
});

it("accepts the imported original for navigation but not for an alias's reference list", async () => {
  const alias = data.sites.find((site) => site.declares && site.name === "Alias")!;
  const use = data.sites.find((site) => !site.declares && site.name === "Alias")!;
  const original = data.sites.find((site) => site.declares && site.name === "Row")!;
  const decoy = data.sites.find((site) => site.declares && site.name === "Other")!;
  const byPlace = new Map(data.sites.map((site) => [positionKey(site.at), site]));
  const uses = usesByDeclaration(data.sites);
  const probe = (destination: number[], wrongList: boolean) => ({
    async definition(at: number[]) {
      if (positionKey(at) === positionKey(use.at)) return destination;
      return byPlace.get(positionKey(at))?.targets[0] ?? null;
    },
    async references(at: number[]) {
      const target = wrongList && positionKey(at) === positionKey(alias.at) ? original.at : at;
      return { target, complete: true, sites: uses.get(positionKey(target)) ?? [] };
    },
    async rename() {
      return null;
    },
  });

  expect(use.targets).toEqual([alias.at]);
  expect(use.alternates).toEqual([original.at]);
  expect(uses.get(positionKey(alias.at))).toContainEqual(use.at);
  expect(uses.get(positionKey(original.at))).not.toContainEqual(use.at);
  const right = await scoreView(data, probe(original.at, false));
  expect(right.conventions.alias).toBe(1);
  expect(right.refCounts.falseComplete).toBe(0);
  const wrong = await scoreView(data, probe(decoy.at, true));
  expect(wrong.counts.wrong).toBe(1);
  expect(wrong.refCounts.falseComplete).toBe(1);
});

it("does not silently serve old definitions after a changed import", async () => {
  const files = { ...input.files, "main.zig": input.files["main.zig"].replace('"lib.zig"', '"elsewhere.zig"') };
  await expect(loadAnswers(manifest, row, { ...input, files }, undefined)).rejects.toThrow(
    "Source changed for handwritten",
  );
});
