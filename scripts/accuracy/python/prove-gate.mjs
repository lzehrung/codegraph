#!/usr/bin/env node
// Shows the rename check renames whose effect is known, listed in tests/accuracy/python/renames.json. A check that
// calls one of them wrong must not judge the engine.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodeAnswers, usesByDeclaration } from "../shared/answers.mjs";
import { readPacked } from "../shared/files.mjs";
import { REPO } from "../shared/projects.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { expectedEdits } from "../shared/view-scorer.mjs";
import { markedDeclarations, markersOf } from "./markers.mjs";
import { ANSWERS, createRenameCheck, projects, renamed } from "./projects.mjs";

const KNOWN = path.join(REPO, "tests/accuracy/python/renames.json");
const LIMIT = 1024 * 1024;

/** All edits of a rename, or those of the declaration and its own uses, less the ones on a line that is left out. */
function editsFor({ rename, leave, alone }, data, texts) {
  const at = markedDeclarations(data, markersOf(data.files, texts)).get(rename);
  const { name } = data.sites.find((site) => positionKey(site.at) === positionKey(at));
  const next = renamed(name, () => "codegraphTruthName");
  const record = data.declarations.find((declaration) => positionKey(declaration.at) === positionKey(at));
  const own = alone ? { ...record, optional: [] } : record;
  const places = [...expectedEdits(usesByDeclaration(data.sites), own, name, next).values()];
  const strings = new Set((record.renameAdded ?? []).map(([place]) => positionKey(place)));
  const edits = places
    .filter((place) => !strings.has(positionKey(place)) && `${data.files[place[0]]}:${place[1]}` !== leave)
    .map(([file, line, column]) => ({
      start: [file, line, column],
      end: [file, line, column + name.length],
      before: name,
      after: next,
    }));
  if (leave && edits.length === places.length) throw new Error(`Nothing of ${rename} is at ${leave}.`);
  return { at, name, next, edits };
}

export async function proveGate(answers = ANSWERS) {
  const known = Map.groupBy(JSON.parse(fs.readFileSync(KNOWN, "utf8")), (entry) => entry.case);
  const available = new Map(projects().map((project) => [path.basename(project.dir), project]));
  const failures = await Promise.all(
    [...known].map(async ([id, entries]) => {
      const project = available.get(id);
      const data = decodeAnswers(readPacked(path.join(answers, `${project.id}.json.gz`), LIMIT));
      const texts = new Map(data.files.map((file) => [file, fs.readFileSync(path.join(project.root, file), "utf8")]));
      const checker = createRenameCheck(project);
      try {
        const wrong = [];
        for (const entry of entries) {
          const { at, name, next, edits } = editsFor(entry, data, texts);
          const { verdict, broken = [] } = await checker.check(at, name, next, edits);
          const reasons = broken.map(([kind]) => kind);
          const expected = verdict === entry.verdict && (!entry.why || reasons.includes(entry.why));
          if (!expected)
            wrong.push(`${id}: ${entry.rename} is ${verdict} (${reasons}), not ${entry.verdict} (${entry.why})`);
        }
        return wrong;
      } finally {
        checker.dispose();
      }
    }),
  );
  return { count: [...known.values()].flat().length, failures: failures.flat() };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { count, failures } = await proveGate(process.argv[2]);
  for (const failure of failures) console.log(failure);
  console.log(`${count - failures.length} of ${count} known renames judged right`);
  process.exitCode = failures.length ? 1 : 0;
}
