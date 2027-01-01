import { expect, it } from "vitest";
import { loadAnswers, readManifest, verify } from "../../../scripts/accuracy/swift/answers.mjs";
import { projectInput, projects } from "../../../scripts/accuracy/swift/projects.mjs";
import { mutants } from "../../../scripts/accuracy/swift/prove-gate.mjs";
import { namesWithPrefixes, scoreCalls } from "../../../scripts/accuracy/cpp/views.mjs";
import { usesByDeclaration } from "../../../scripts/accuracy/shared/answers.mjs";
import { positionKey } from "../../../scripts/accuracy/shared/scorer.mjs";

const manifest = readManifest();
const row = manifest.sets.find(({ id }: { id: string }) => id === "handwritten");
const input = projectInput((await projects("-", "handwritten"))[0]);
const data = await loadAnswers(manifest, row, input, undefined);

it("keeps the receiver property distinct from its shadow and includes both written projections", () => {
  expect(verify(input, data)).toEqual([]);
  const property = data.sites.find((s) => s.name === "title" && s.declares && s.reason === "property");
  const local = data.sites.find((s) => s.name === "title" && s.declares && s.reason === "variable");
  expect(property && local).toBeTruthy();
  if (!property || !local) return;
  const uses = usesByDeclaration(data.sites);
  const spellings = new Map(data.sites.map((s) => [positionKey(s.at), s.name]));
  expect(uses.get(positionKey(property.at))?.map((at: number[]) => spellings.get(positionKey(at)))).toEqual([
    "title",
    "$title",
    "_title",
    "title",
  ]);
  expect(uses.get(positionKey(local.at))?.map((at: number[]) => spellings.get(positionKey(at)))).toEqual(["title"]);
});

it("does not move a projected reference onto the plain name later on the line", () => {
  const sites = [
    { at: [0, 2, 62], name: "_score" },
    { at: [0, 2, 70], name: "$score" },
    { at: [0, 2, 78], name: "score" },
  ];
  const at = namesWithPrefixes(sites);
  expect(sites.map((site) => at(site.at, "score"))).toEqual(sites.map((site) => site.at));
  expect(at([0, 2, 60], "score")).toEqual([0, 2, 78]);
});

it.each(Object.entries(mutants(data)))("rejects the planted Swift defect: %s", (_, altered) => {
  expect(verify(input, altered)).toHaveLength(1);
});

it("does not count a swapped callee as a real call", () => {
  const witness = data.calls?.[0];
  expect(witness).toBeDefined();
  if (!witness) return;
  const [at, from, [callee]] = witness;
  const good = scoreCalls(data, new Set(), [[at, from, callee]]);
  const swapped = scoreCalls(data, new Set(), [[at, from, from]]);
  expect(good.right).toBe(1);
  expect(good.wrong).toEqual([]);
  expect(swapped.right).toBe(0);
  expect(swapped.wrong).toHaveLength(1);
  expect(swapped.missing.some((site) => site.at[1] === at[1])).toBe(true);
});
