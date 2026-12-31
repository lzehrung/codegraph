#!/usr/bin/env node
// Plants mistakes in the answers and in renames: a check that lets one pass proves nothing.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { contradictions, markedDeclarations, markersOf } from "../python/markers.mjs";
import { usesByDeclaration } from "../shared/answers.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { expectedEdits } from "../shared/view-scorer.mjs";
import { loadAnswers, readManifest } from "./answers.mjs";
import { projectInput, projects, runJudge } from "./projects.mjs";

/** The answers with one mistake each: every use of one declaration leads to another one. */
export function mutants(data, texts) {
  const at = markedDeclarations(data, markersOf(data.files, texts));
  const swapped = {
    "takes the data source of the same name": ["vpc", "vpc_data"],
    "takes the output of the calling module": ["subnet_id", "main_output"],
    "takes the variable of the calling module": ["child_zones", "zones"],
    "takes the variable that a `for` hides": ["inner_region", "region"],
    "takes the outer block for the inner iterator": ["part", "ingress"],
    "takes the output of another module": ["dns_zone", "subnet_id"],
    "takes the provider for its alias": ["west", "aws"],
  };
  return Object.fromEntries(
    Object.entries(swapped).map(([title, [from, to]]) => {
      const key = positionKey(at.get(from));
      const change = (site) =>
        site.role !== "decl" && site.targets.some((target) => positionKey(target) === key)
          ? { ...site, targets: [at.get(to)] }
          : site;
      return [title, { ...data, sites: data.sites.map(change) }];
    }),
  );
}

// `leave` names a file whose uses keep the old name.
const RENAMES = [
  { id: "region", verdict: "equivalent" },
  { id: "region", leave: "environments/production.tfvars", verdict: "falseSafe" },
  { id: "region", next: "zones", verdict: "falseSafe" },
  { id: "vpc", verdict: "equivalent" },
  { id: "network", leave: "moves.tf", verdict: "falseSafe" },
  { id: "subnet_id", verdict: "equivalent" },
  { id: "subnet_id", leave: "main.tf", verdict: "falseSafe" },
  { id: "child_vpc", leave: "main.tf", verdict: "falseSafe" },
  { id: "loop_zone", verdict: "equivalent" },
  // Nothing fails: the inner name now is the outer one.
  { id: "inner_zone", next: "region", verdict: "falseSafe" },
  { id: "part", next: "ingress", verdict: "falseSafe" },
  { id: "west", verdict: "equivalent" },
  { id: "template_region", verdict: "equivalent" },
  { id: "template_region", leave: "templates/user-data.tftpl", verdict: "falseSafe" },
];

export function plannedRename(data, texts, { id, leave = "", next = "renamed_for_proof" }) {
  const at = markedDeclarations(data, markersOf(data.files, texts)).get(id);
  const { name } = data.sites.find((site) => positionKey(site.at) === positionKey(at));
  const record = data.declarations.find((each) => positionKey(each.at) === positionKey(at));
  const places = [...expectedEdits(usesByDeclaration(data.sites), record, name, next).values()];
  const edits = places
    .filter(([file]) => data.files[file] !== leave)
    .map(([file, line, column]) => ({
      start: [file, line, column],
      end: [file, line, column + name.length],
      before: name,
      after: next,
    }));
  if (leave && edits.length === places.length) throw new Error(`Nothing of ${id} is at ${leave}.`);
  return { at, name, next, edits };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, directory, cache] = process.argv.slice(2);
  if (mode !== "--mutants")
    throw new Error(
      "Usage: prove-gate.mjs --mutants [answers-directory] [cache-directory], in scripts/accuracy/terraform",
    );
  const manifest = readManifest(directory);
  const [project] = await projects("-", "handwritten");
  const input = projectInput(project);
  const data = await loadAnswers(
    manifest,
    manifest.sets.find(({ id }) => id === project.id),
    input,
    cache,
    directory,
  );
  const texts = new Map(Object.entries(input.files));
  assert.deepEqual(contradictions(data, texts).failures, []);
  for (const [mistake, mutated] of Object.entries(mutants(data, texts))) {
    assert.ok(contradictions(mutated, texts).failures.length, mistake);
    console.log(`caught: ${mistake}`);
  }
  const renames = RENAMES.map((rename) => [plannedRename(data, texts, rename)]);
  const [found] = (await runJudge("rename", [{ ...input, renames }])).result;
  for (const [i, [{ verdict, why }]] of found.entries())
    console.log(`${RENAMES[i].id} ${RENAMES[i].next ?? ""} ${RENAMES[i].leave ?? ""}: ${verdict} ${why ?? ""}`);
  assert.deepEqual(
    found.map(([{ verdict }]) => verdict),
    RENAMES.map(({ verdict }) => verdict),
  );
}
