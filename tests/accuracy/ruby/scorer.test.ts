import { describe, expect, it } from "vitest";
import { rubyPlaces } from "../../../scripts/accuracy/combos/ruby-places.mjs";
import { contradictions, markedDeclarations, markersOf } from "../../../scripts/accuracy/python/markers.mjs";
import { likely, loadAnswers, readManifest } from "../../../scripts/accuracy/ruby/answers.mjs";
import { projectInput, projects } from "../../../scripts/accuracy/ruby/projects.mjs";
import { mutants } from "../../../scripts/accuracy/ruby/prove-gate.mjs";
import type { Site } from "../../../scripts/accuracy/shared/sealed.mjs";
import { positionKey } from "../../../scripts/accuracy/shared/scorer.mjs";
import { scoreView } from "../../../scripts/accuracy/shared/view-scorer.mjs";

type Place = number[];

const manifest = readManifest();
const set = manifest.sets.find(({ id }: { id: string }) => id === "handwritten");
const [project] = await projects("-", "handwritten");
const input = projectInput(project);
const data = await loadAnswers(manifest, set, input, undefined);
const texts = new Map<string, string>(Object.entries(input.files));
const declared: Map<string, Place> = markedDeclarations(data, markersOf(data.files, texts));
const at = (id: string) => declared.get(id)!;
const site = (file: string, snippet: string, name: string): Site => {
  const line = texts
    .get(file)!
    .split("\n")
    .findIndex((text) => text.includes(snippet));
  const index = data.files.indexOf(file);
  const found = data.sites.findLast((s) => s.at[0] === index && s.at[1] === line + 1 && s.name === name);
  if (!found) throw new Error(`No ${name} at ${snippet}.`);
  return found;
};

/** Scores one answer for the definition of a name; everything else is not asked. */
function scoreDefinition(asked: Site, answer: Place | null) {
  const view = { ...data, sites: [asked], declarations: [] };
  const probe = { definition: async () => answer, references: async () => null, rename: async () => null };
  return scoreView(view, probe, async () => ({ verdict: "equivalent" }));
}

describe("Ruby answers", () => {
  it("say what the comments in the workspace say", () => {
    const { failures, checked } = contradictions(data, texts);
    expect(failures).toEqual([]);
    expect(checked).toBeGreaterThan(150);
    expect(data.errors).toEqual([]);
  });

  it.each(Object.entries(mutants(data, texts)))("detect a planted mistake: %s", (_, changed) => {
    expect(contradictions(changed, texts).failures).not.toEqual([]);
  });

  it("keep a call undecided if nobody can prove its receiver, and say what a run has reached", () => {
    const ran = site("receivers.rb", "def ask", "call_out");
    expect(ran).toMatchObject({ unknown: true, reason: "ran", targets: [at("cat_call")] });
    expect(site("receivers.rb", "def never_asked", "call_out")).toMatchObject({ unknown: true, targets: [] });
    expect(site("blocks.rb", "instance_eval { note }", "note").unknown).toBe(true);
    // Nothing in the project has this name, so the receiver does not matter.
    expect(site("receivers.rb", "text.upcase", "upcase")).toMatchObject({ targets: [], reason: "outside" });
  });

  it("link a key without a value only to the parameter of a method that is known", () => {
    expect(site("keywords.rb", "def double", "count").alternates).toEqual([at("tally_count")]);
    expect(site("keywords.rb", "def add", "count")).toMatchObject({ targets: [at("add_count")], alternates: [] });
    const optional = data.declarations.find(
      (each) => positionKey(each.at) === positionKey(at("tally_count")),
    )?.optional;
    expect(optional).toContainEqual(site("keywords.rb", "def add", "count").at);
  });

  it("let the word that delegates a method be a use of the method behind it", () => {
    const optional = (id: string) =>
      data.declarations.find((each) => positionKey(each.at) === positionKey(at(id)))?.optional;
    expect(optional("wallet_tier")).toEqual([at("member_tier")]);
    expect(optional("wallet_owner")).toEqual([at("member_owner")]);
    expect(optional("wallet_plan")).toEqual([at("guest_plan")]);
    expect(optional("member_wallet")).toBeUndefined();
  });

  it("keep a variable undecided if a block that nobody can place can write it", () => {
    // The only write is in such a block, so the project may have the variable, or nobody has.
    expect(site("undecided.rb", "def length", "@length")).toMatchObject({ unknown: true, targets: [] });
    const both = site("undecided.rb", "def height", "@height");
    expect(both).toMatchObject({ unknown: true, targets: [at("timer_height")] });
    expect(data.declarations.map(({ at: place }) => positionKey(place))).toContain(positionKey(at("timer_height")));
  });

  it("keep a name undecided if a block that never ran can define it", () => {
    for (const [snippet, name] of [
      ["let(:shade)", "shade"],
      ["let(:tint)", "tint"],
      ["before { shade }", "shade"],
      ["define_singleton_method(:glow)", "glow"],
      ["def use = glow", "glow"],
    ])
      expect(site("undecided.rb", snippet!, name!)).toMatchObject({ unknown: true, targets: [] });
  });

  it("take a helper and the method that it calls for one name", () => {
    const helper = site("undecided.rb", "helper_method :drawers", "drawers").at;
    const both = [helper, at("desk_drawers")];
    expect(site("undecided.rb", "helper_method :drawers", "drawers").targets).toEqual(both);
    expect(site("undecided.rb", "def open_all", "drawers").targets).toEqual(both);
  });

  it("score an answer that a run has reached as right, and another method as neither right nor wrong", async () => {
    const asked = site("receivers.rb", "def ask", "call_out");
    expect((await scoreDefinition(asked, at("cat_call"))).counts).toMatchObject({ right: 1, claimsUnknown: 0 });
    const other = await scoreDefinition(asked, at("cow_call"));
    expect(other.counts).toMatchObject({ right: 0, wrong: 0, claimsUnknown: 1 });
    expect(likely(data, other)).toEqual({ hit: 0, miss: 0, other: 1 });
    const never = await scoreDefinition(site("receivers.rb", "def never_asked", "call_out"), at("cow_call"));
    expect(likely(data, never)).toEqual({ hit: 1, miss: 0, other: 0 });
    const elsewhere = await scoreDefinition(site("receivers.rb", "def never_asked", "call_out"), at("top_limit"));
    expect(likely(data, elsewhere)).toEqual({ hit: 0, miss: 1, other: 0 });
  });

  it("accept every opening of a class, and link a reader with its variable", () => {
    const record = data.declarations.find(({ at: place }) => positionKey(place) === positionKey(at("parcel_first")));
    expect(record?.optional).toEqual([at("parcel_second")]);
    expect(data.relations).toContainEqual([
      "reader",
      [at("parcel_weight")],
      expect.arrayContaining([at("weight_variable")]),
    ]);
  });

  it("refuse answers for other text", async () => {
    const files = { ...input.files, "nesting.rb": `${input.files["nesting.rb"]}\nADDED = 1\n` };
    await expect(loadAnswers(manifest, set, { ...input, files }, undefined)).rejects.toThrow(
      "Source changed for handwritten",
    );
  });

  it("cover every everyday form", () => {
    const programs = manifest.sets.filter(({ id }: { id: string }) => id.startsWith("program-"));
    expect(programs.map(({ id }: { id: string }) => id)).toEqual([...rubyPlaces()].map(({ id }) => id).sort());
  });
});
