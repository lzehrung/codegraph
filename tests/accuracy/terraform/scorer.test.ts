import { describe, expect, it } from "vitest";
import { terraformForms } from "../../../scripts/accuracy/combos/terraform-forms.mjs";
import { terraformPlaces } from "../../../scripts/accuracy/combos/terraform-places.mjs";
import { contradictions, markedDeclarations, markersOf } from "../../../scripts/accuracy/python/markers.mjs";
import type { Site } from "../../../scripts/accuracy/shared/sealed.mjs";
import { scoreView } from "../../../scripts/accuracy/shared/view-scorer.mjs";
import { count, loadAnswers, readManifest } from "../../../scripts/accuracy/terraform/answers.mjs";
import { projectInput, projects } from "../../../scripts/accuracy/terraform/projects.mjs";
import { mutants, plannedRename } from "../../../scripts/accuracy/terraform/prove-gate.mjs";

type Place = number[];

const manifest = readManifest();
const set = manifest.sets.find(({ id }: { id: string }) => id === "handwritten");
const [project] = await projects("-", "handwritten");
const input = projectInput(project);
const data = await loadAnswers(manifest, set, input, undefined);
const texts = new Map<string, string>(Object.entries(input.files));
const declared: Map<string, Place> = markedDeclarations(data, markersOf(data.files, texts));
const at = (id: string) => declared.get(id)!;
/** The names that are spelled alike in the first line with a text. */
const sites = (file: string, snippet: string, name: string): Site[] => {
  const line = texts.get(file)!.split("\n");
  const row = line.findIndex((text) => text.includes(snippet)) + 1;
  return data.sites.filter((s) => s.at[0] === data.files.indexOf(file) && s.at[1] === row && s.name === name);
};

/** Scores one answer for the definition of a name; everything else is not asked. */
async function scoreDefinition(asked: Site, answer: Place | null) {
  const view = { ...data, sites: [asked], declarations: [] };
  const probe = { definition: async () => answer, references: async () => null, rename: async () => null };
  const report = await scoreView(view, probe, async () => ({ verdict: "equivalent" }), { recordMissing: true });
  return { counts: report.counts, ...count({ ...data, sites: [asked] }, report) };
}

describe("Terraform answers", () => {
  it("say what the comments in the workspace say", () => {
    const { failures, checked } = contradictions(data, texts);
    expect(failures).toEqual([]);
    expect(checked).toBeGreaterThan(100);
    expect(data.disagreements).toEqual([]);
  });

  it.each(Object.entries(mutants(data, texts)))("detect a planted mistake: %s", (_, changed) => {
    expect(contradictions(changed, texts).failures).not.toEqual([]);
  });

  it("tell the provider of the called module from the caller's", () => {
    const [child, own] = sites("main.tf", "aws      = aws", "aws");
    expect(child?.targets).toEqual([at("child_aws")]);
    expect(own?.targets).toEqual([at("aws")]);
  });

  it("accept an answer and no answer for `each`", async () => {
    const [each] = sites("main.tf", "cidr_block = each.value", "each");
    const [line, column] = [each!.at[1] - 1, 3];
    expect(each!.targets).toEqual([[each!.at[0], line, column]]);
    expect((await scoreDefinition(each!, null)).counts).toMatchObject({ refusesCorrectly: 1, missing: 0 });
    expect((await scoreDefinition(each!, each!.targets[0]!)).counts).toMatchObject({ right: 1 });
    expect((await scoreDefinition(each!, at("vpc"))).counts).toMatchObject({ wrong: 1 });
  });

  it("leave a name undecided that Terraform refuses, and one of a remote module outside", () => {
    expect(sites("outputs.tf", "value = var.lost", "lost")[0]).toMatchObject({ unknown: true, targets: [] });
    expect(sites("main.tf", "module.far.s3_bucket_id", "s3_bucket_id")[0]).toMatchObject({ targets: [] });
    expect(sites("main.tf", "module.far.s3_bucket_id", "s3_bucket_id")[0]?.unknown).toBeFalsy();
  });

  it("rename a variable in every `.tfvars` file of its module", () => {
    const { edits } = plannedRename(data, texts, { id: "region" });
    const files = new Set(edits.map(({ start }: { start: Place }) => data.files[start[0]!]));
    expect([...files].sort()).toEqual([
      "environments/production.tfvars",
      "main.tf",
      "settings_override.tf",
      "terraform.tfvars",
      "variables.tf",
    ]);
  });

  it("refuse answers for other text", async () => {
    const files = { ...input.files, "main.tf": `${input.files["main.tf"]}\nlocals {}\n` };
    await expect(loadAnswers(manifest, set, { ...input, files }, undefined)).rejects.toThrow(
      "Source changed for handwritten",
    );
  });

  it("cover every place of the generator", () => {
    const programs = manifest.sets.filter(({ id }: { id: string }) => id.startsWith("program-"));
    const written = [...terraformPlaces(), ...terraformForms].map(({ id }) => id);
    expect(programs.map(({ id }: { id: string }) => id)).toEqual(written.sort());
  });
});
