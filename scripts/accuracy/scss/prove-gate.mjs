#!/usr/bin/env node
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { positionKey } from "../shared/scorer.mjs";
import { scoreView } from "../shared/view-scorer.mjs";
import { usesByDeclaration } from "../shared/answers.mjs";
import { loadAnswers, readManifest, verify } from "./answers.mjs";
import { projectInput, projects, runJudge } from "./projects.mjs";

export function mutants(data) {
  const consumer = data.sites.find((site) => site.role === "css-consumer" && site.name === "card");
  const outside = data.sites.find((site) => site.role === "css-consumer" && site.name === "external");
  const call = data.sites.find((site) => site.role === "function" && site.name === "ui-doubled");
  const unknown = data.sites.find((site) => site.name === "$unreached");
  const decoy = data.sites.find(
    (site) => site.declares && site.name === "card" && site.at[0] !== consumer.targets[0][0],
  );
  const changed = (which, edits) => ({
    ...data,
    sites: data.sites.map((site) => (site === which ? { ...site, ...edits } : site)),
  });
  return {
    wrongCssOwner: changed(consumer, { targets: [decoy.at] }),
    nonexistentExport: changed(outside, { targets: consumer.targets }),
    missedSassCall: changed(call, { targets: [] }),
    unreachedAsOutside: changed(unknown, { unknown: false }),
  };
}

export async function lists(data, omit) {
  const byPlace = new Map(data.sites.map((site) => [positionKey(site.at), site]));
  const uses = usesByDeclaration(data.sites);
  const consumer = data.sites.find((site) => site.role === "css-consumer" && site.name === "card");
  const [owner] = consumer.targets;
  const result = await scoreView(data, {
    async definition(at) {
      return byPlace.get(positionKey(at)).targets[0] ?? null;
    },
    async references(at) {
      const sites = uses.get(positionKey(at)) ?? [];
      return {
        target: at,
        complete: true,
        sites:
          omit && positionKey(at) === positionKey(owner)
            ? sites.filter((place) => positionKey(place) !== positionKey(consumer.at))
            : sites,
      };
    },
    async rename() {
      return null;
    },
  });
  return result.falseComplete;
}

async function proveRenames() {
  const project = projectInput({
    id: "rename-control",
    files: { "main.scss": "$size: 17;\n.card { --value:#{$size}; }\n" },
  });
  const change = (line, column) => ({
    start: [0, line, column],
    end: [0, line, column + 5],
    before: "$size",
    after: "$depth",
  });
  const renamed = { at: [0, 1, 1], name: "$size", next: "$depth" };
  const work = {
    ...project,
    renames: [[{ ...renamed, edits: [change(1, 1), change(2, 19)] }], [{ ...renamed, edits: [change(1, 1)] }]],
  };
  const unobserved = projectInput({
    id: "unobserved-name",
    files: { "main.scss": project.files["main.scss"] + "@if false { .hidden { width: $size; } }\n" },
  });
  const {
    result: [[valid, invalid], [unchanged]],
  } = await runJudge("rename", [work, { ...unobserved, renames: [work.renames[0]] }]);
  assert.equal(valid[0].verdict, "equivalent");
  assert.equal(invalid[0].why, "new compiler or bundler error");
  assert.equal(unchanged[0].verdict, "equivalent");
  assert.equal(unchanged[0].bindings, "incomplete");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [flag, directory] = process.argv.slice(2);
  assert.equal(flag, "--mutants");
  const manifest = readManifest(directory);
  const input = projectInput(projects("-", "handwritten")[0]);
  const data = await loadAnswers(
    manifest,
    manifest.sets.find(({ id }) => id === input.id),
    input,
    undefined,
    directory,
  );
  assert.deepEqual(verify(input, data), []);
  for (const [name, mutant] of Object.entries(mutants(data))) {
    assert.equal(verify(input, mutant).length, 1);
    console.log(`caught: ${name}`);
  }
  assert.equal((await lists(data, false)).length, 0);
  assert.equal((await lists(data, true)).length, 1);
  await proveRenames();
  console.log("caught: incomplete CSS Module list and incomplete applied Sass rename");
}
