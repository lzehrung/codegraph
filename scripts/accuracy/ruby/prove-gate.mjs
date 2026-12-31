#!/usr/bin/env node
// Plants mistakes in the answers and in renames: a check that lets one pass proves nothing.
import assert from "node:assert/strict";
import { contradictions, markedDeclarations, markersOf } from "../python/markers.mjs";
import { usesByDeclaration } from "../shared/answers.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { expectedEdits } from "../shared/view-scorer.mjs";
import { loadAnswers, readManifest } from "./answers.mjs";
import { projectInput, projects, runJudge } from "./projects.mjs";

/** Answers of the marked workspace, each with one mistake that a judge could make. */
export function mutants(data, texts) {
  const at = markedDeclarations(data, markersOf(data.files, texts));
  const target = (id) => positionKey(at.get(id));
  const changed = (isMeant, change) => ({
    ...data,
    sites: data.sites.map((site) => (!site.declares && isMeant(site) ? { ...site, ...change(site) } : site)),
  });
  const means = (id) => (site) => site.targets.some((place) => positionKey(place) === target(id));
  const only = (site, id) => ({ targets: site.targets.filter((place) => positionKey(place) === target(id)) });
  return {
    "drops the second opening of a class": changed(means("parcel_second"), (site) => only(site, "parcel_first")),
    "finds the constant of the outer module from a compact definition": changed(means("top_limit"), () => ({
      targets: [at.get("store_limit")],
    })),
    "ignores a prepended module": changed(means("loud_header"), () => ({ targets: [at.get("plain_header")] })),
    "takes the method of the base class": changed(means("dog_speak"), () => ({ targets: [at.get("animal_speak")] })),
    "mixes the variable of a class with that of its objects": changed(means("object_unit"), () => ({
      targets: [at.get("class_unit")],
    })),
    "finds a project method for a library call": changed(
      ({ name }) => name === "upcase",
      () => ({ targets: [at.get("cat_call")] }),
    ),
  };
}

/** Renames in the marked workspace whose effect is known: `leave` drops the edits on a line, `next` is the new name. */
export const RENAMES = [
  { id: "threshold", verdict: "equivalent" },
  { id: "threshold", leave: "reopen_first.rb", verdict: "falseSafe" },
  { id: "store_limit", verdict: "equivalent" },
  { id: "label_text", leave: "nesting.rb", verdict: "falseSafe" },
  // Its `super` finds nothing under the new name.
  { id: "dog_speak", verdict: "falseSafe" },
  { id: "basket_sum", verdict: "equivalent" },
  { id: "basket_sum", next: "prices", verdict: "falseSafe" },
  { id: "parcel_weight", verdict: "falseSafe" },
  { id: "invoice", verdict: "falseSafe" },
  // `new(price:)` writes the keyword and a local variable with one name.
  { id: "price", verdict: "falseSafe" },
  { id: "seat", verdict: "equivalent" },
  { id: "seat", leave: "keywords.rb:12", verdict: "falseSafe" },
];

export function plannedRename(data, texts, { id, leave, next = "renamed_for_proof" }) {
  const at = markedDeclarations(data, markersOf(data.files, texts)).get(id);
  const { name } = data.sites.find((site) => positionKey(site.at) === positionKey(at));
  const record = data.declarations.find((each) => positionKey(each.at) === positionKey(at));
  const after = /^\p{Lu}/u.test(name) ? "RenamedForProof" : next;
  const kept = ([file, line]) =>
    positionKey([file, line]) !== positionKey(at.slice(0, 2)) &&
    [data.files[file], `${data.files[file]}:${line}`].includes(leave);
  const places = [...expectedEdits(usesByDeclaration(data.sites), record, name, after).values()];
  const edits = places
    .filter((place) => !kept(place))
    .map(([file, line, column]) => ({
      start: [file, line, column],
      end: [file, line, column + name.length],
      before: name,
      after,
    }));
  if (leave && edits.length === places.length) throw new Error(`Nothing of ${id} is at ${leave}.`);
  return { at, name, next: after, edits };
}

if (import.meta.main) {
  const [mode, directory] = process.argv.slice(2);
  if (mode !== "--mutants")
    throw new Error("Usage: node scripts/accuracy/ruby/prove-gate.mjs --mutants [answers-directory]");
  const manifest = readManifest(directory);
  const set = manifest.sets.find(({ id }) => id === "handwritten");
  const [project] = await projects("-", "handwritten");
  const input = projectInput(project);
  const data = await loadAnswers(manifest, set, input, undefined, directory);
  const texts = new Map(Object.entries(input.files));
  assert.deepEqual(contradictions(data, texts).failures, []);
  for (const [name, mutated] of Object.entries(mutants(data, texts))) {
    assert.ok(contradictions(mutated, texts).failures.length, name);
    console.log(`caught: ${name}`);
  }
  const renames = RENAMES.map((rename) => [plannedRename(data, texts, rename)]);
  const {
    result: [found],
  } = await runJudge("rename", [{ ...input, renames }], [data]);
  for (const [i, [{ verdict, why }]] of found.entries()) {
    const { id, leave, next } = RENAMES[i];
    console.log(`${id}${next ? ` to ${next}` : ""}${leave ? ` without ${leave}` : ""}: ${verdict} ${why ?? ""}`);
  }
  assert.deepEqual(
    found.map(([{ verdict }]) => verdict),
    RENAMES.map(({ verdict }) => verdict),
  );
}
