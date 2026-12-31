import { describe, expect, it } from "vitest";
import { sqlPlaces } from "../../../scripts/accuracy/combos/sql-places.mjs";
import { contradictions, markedDeclarations, markersOf } from "../../../scripts/accuracy/python/markers.mjs";
import type { Site } from "../../../scripts/accuracy/shared/sealed.mjs";
import { positionKey } from "../../../scripts/accuracy/shared/scorer.mjs";
import { scoreView } from "../../../scripts/accuracy/shared/view-scorer.mjs";
import { count, loadAnswers, markedTexts, readManifest } from "../../../scripts/accuracy/sql/answers.mjs";
import { projectInput, projects } from "../../../scripts/accuracy/sql/projects.mjs";
import { mutants } from "../../../scripts/accuracy/sql/prove-gate.mjs";

type Place = number[];

const manifest = readManifest();
const set = manifest.sets.find(({ id }: { id: string }) => id === "handwritten");
const [project] = await projects("-", "handwritten");
const input = projectInput(project);
const data = await loadAnswers(manifest, set, input, undefined);
const texts = markedTexts(input.files);
const declared: Map<string, Place> = markedDeclarations(data, markersOf(data.files, texts));
const at = (id: string) => declared.get(id)!;
const site = (file: string, snippet: string, name: string): Site => {
  const line = texts
    .get(file)!
    .split("\n")
    .findIndex((text) => text.includes(snippet));
  const index = data.files.indexOf(file);
  const found = data.sites.find((s) => s.at[0] === index && s.at[1] === line + 1 && s.name === name);
  if (!found) throw new Error(`No ${name} at ${snippet}.`);
  return found;
};

/** Scores one answer for the definition of a name; everything else is not asked. */
async function scoreDefinition(asked: Site, answer: Place | null) {
  const view = { ...data, sites: [asked], declarations: [] };
  const probe = { definition: async () => answer, references: async () => null, rename: async () => null };
  const report = await scoreView(view, probe, async () => ({ verdict: "equivalent" }), { recordMissing: true });
  return count({ ...data, sites: [asked] }, report);
}

describe("SQL answers", () => {
  it("say what the comments in the workspace say", () => {
    const { failures, checked } = contradictions(data, texts);
    expect(failures).toEqual([]);
    expect(checked).toBeGreaterThan(200);
  });

  it.each(Object.entries(mutants(data, texts)))("detect a planted mistake: %s", (_, changed) => {
    expect(contradictions(changed, texts).failures).not.toEqual([]);
  });

  it("leave the names of a statement undecided that the database refuses", () => {
    expect(site("queries.sql", "select missing", "missing")).toMatchObject({ unknown: true, targets: [] });
    expect(data.errors).toEqual([[expect.any(Number), expect.any(Number), 1, 'column "missing" does not exist']]);
  });

  it("accept the statement that made a table under its old name", () => {
    const use = site("queries.sql", "insert into shop.orders", "orders");
    expect(use.targets).toEqual([at("orders")]);
    expect(use.alternates).toEqual([at("purchases")]);
  });

  it("count the table of a column as near, and another table as wrong", async () => {
    const column = site("queries.sql", "returning target.amount", "amount");
    expect((await scoreDefinition(column, at("orders"))).counts).toMatchObject({ near: 1, wrong: 0, right: 0 });
    expect((await scoreDefinition(column, at("customers"))).counts).toMatchObject({ near: 0, wrong: 1 });
    expect((await scoreDefinition(column, at("amount"))).counts).toMatchObject({ near: 0, right: 1 });
    expect((await scoreDefinition(column, null)).kinds.column).toMatchObject({ names: 1, missing: 1 });
  });

  it("refuse answers for other text", async () => {
    const files = { ...input.files, "queries.sql": `${input.files["queries.sql"]}\nselect 1;\n` };
    await expect(loadAnswers(manifest, set, { ...input, files }, undefined)).rejects.toThrow(
      "Source changed for handwritten",
    );
  });

  it("cover every place of the generator", () => {
    const programs = manifest.sets.filter(({ id }: { id: string }) => id.startsWith("program-"));
    expect(programs.map(({ id }: { id: string }) => id)).toEqual([...sqlPlaces()].map(({ id }) => id).sort());
  });
});
