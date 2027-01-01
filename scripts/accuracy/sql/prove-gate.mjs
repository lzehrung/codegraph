#!/usr/bin/env node
// Plants mistakes in the answers and in renames: a check that lets one pass proves nothing.
import assert from "node:assert/strict";
import { contradictions, markedDeclarations, markersOf } from "../python/markers.mjs";
import { usesByDeclaration } from "../shared/answers.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { expectedEdits } from "../shared/view-scorer.mjs";
import { loadAnswers, markedTexts, readManifest } from "./answers.mjs";
import { projectInput, projects, runJudge } from "./projects.mjs";

/** Answers of the marked workspace, each with one mistake that a judge could make. */
export function mutants(data, texts) {
  const at = markedDeclarations(data, markersOf(data.files, texts));
  const target = (id) => positionKey(at.get(id));
  const swap = (from, to) => ({
    ...data,
    sites: data.sites.map((site) =>
      !site.declares && site.targets.some((place) => positionKey(place) === target(from))
        ? { ...site, targets: [at.get(to)] }
        : site,
    ),
  });
  return {
    "takes the table of another schema": swap("customers", "old_customers"),
    "finds the table that a query in WITH hides": swap("hidden", "old_customers"),
    "keeps the name from before a rename": swap("orders", "purchases"),
    "finds the table from before DROP and CREATE": swap("scratch_again", "scratch"),
    "lets a skipped CREATE define the table": swap("scratch_again", "scratch_skipped"),
    "mixes two functions of one name": swap("spent_region", "spent"),
    "takes the alias of the outer query": swap("inner_x", "outer_x"),
    "takes the trigger of another table": swap("customers_touch", "touch"),
    "takes the column that a result renames": swap("worth", "amount"),
  };
}

/** Renames whose effect is known: `leave` drops the edits on a line or in a file, `next` is the new name. */
export const RENAMES = {
  handwritten: [
    { id: "orders", verdict: "equivalent" },
    { id: "customers", leave: "queries.sql", verdict: "falseSafe" },
    { id: "customer_name", next: "region", verdict: "falseSafe" },
    // A message in a function has the word too.
    { id: "amount", verdict: "unknown" },
    { id: "worth", leave: "queries.sql", verdict: "falseSafe" },
    { id: "by_customer", verdict: "equivalent" },
    { id: "spent", verdict: "equivalent" },
    // The other function of this name takes over, or the call fails.
    { id: "spent_region", leave: "queries.sql", verdict: "falseSafe" },
    { id: "customer", leave: "queries.sql", verdict: "falseSafe" },
    // Only the meaning of a name changes: nothing fails.
    { id: "inner_x", leave: "queries.sql", verdict: "falseSafe" },
    { id: "note", leave: "migrations/003_code.sql", verdict: "falseSafe" },
    { id: "hidden", verdict: "equivalent" },
    // The judge cannot explain the other `key`. It is a word of the language, and the new name is none.
    { id: "set_key", also: { file: "migrations/003_code.sql", text: "key >" }, verdict: "unknown" },
    // The new name needs no quotes any more.
    { id: "quoted_type", verdict: "equivalent" },
  ],
  "handwritten-sqlite": [
    { id: "users", verdict: "equivalent" },
    { id: "buyer", verdict: "equivalent" },
    { id: "worth", leave: "2_change.sql", verdict: "falseSafe" },
    { id: "user_name", leave: "2_change.sql", verdict: "falseSafe" },
    { id: "inner_x", leave: "2_change.sql", verdict: "falseSafe" },
  ],
};

export function plannedRename(data, texts, { id, leave, also, next = "renamed_for_proof" }) {
  const at = markedDeclarations(data, markersOf(data.files, texts)).get(id);
  const { name } = data.sites.find((site) => positionKey(site.at) === positionKey(at));
  const record = data.declarations.find((each) => positionKey(each.at) === positionKey(at));
  const kept = (place) => positionKey(place) !== positionKey(at) && data.files[place[0]] === leave;
  const places = [...expectedEdits(usesByDeclaration(data.sites), record, name, next).values()];
  if (also) {
    const lines = texts.get(also.file).split("\n");
    const line = lines.findIndex((each) => each.includes(also.text));
    places.push([data.files.indexOf(also.file), line + 1, lines[line].indexOf(also.text) + 1]);
  }
  const edits = places
    .filter((place) => !kept(place))
    .map(([file, line, column]) => {
      const isQuoted = texts.get(data.files[file]).split("\n")[line - 1][column - 1] === '"';
      const start = column + (isQuoted ? 1 : 0);
      return { start: [file, line, start], end: [file, line, start + name.length], before: name, after: next };
    });
  if (leave && edits.length === places.length) throw new Error(`Nothing of ${id} is at ${leave}.`);
  return { at, name, next, edits };
}

if (import.meta.main) {
  const [mode, directory] = process.argv.slice(2);
  if (mode !== "--mutants")
    throw new Error("Usage: node scripts/accuracy/sql/prove-gate.mjs --mutants [answers-directory] [cache-directory]");
  const manifest = readManifest(directory);
  for (const [name, planned] of Object.entries(RENAMES)) {
    const set = manifest.sets.find(({ id }) => id === name);
    const [project] = await projects("-", name);
    const input = projectInput(project);
    const data = await loadAnswers(manifest, set, input, process.argv[4], directory);
    const texts = markedTexts(input.files);
    assert.deepEqual(contradictions(data, texts).failures, []);
    for (const [mistake, mutated] of Object.entries(name === "handwritten" ? mutants(data, texts) : {})) {
      assert.ok(contradictions(mutated, texts).failures.length, mistake);
      console.log(`caught: ${mistake}`);
    }
    const renames = planned.map((rename) => [plannedRename(data, texts, rename)]);
    const {
      result: [found],
    } = await runJudge("rename", [{ ...input, renames }]);
    for (const [i, [{ verdict, why }]] of found.entries()) {
      const { id, leave, next } = planned[i];
      console.log(`${id}${next ? ` to ${next}` : ""}${leave ? ` without ${leave}` : ""}: ${verdict} ${why ?? ""}`);
    }
    assert.deepEqual(
      found.map(([{ verdict }]) => verdict),
      planned.map(({ verdict }) => verdict),
    );
  }
}
