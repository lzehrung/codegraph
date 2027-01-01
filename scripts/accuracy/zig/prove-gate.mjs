#!/usr/bin/env node
import assert from "node:assert/strict";
import { usesByDeclaration } from "../shared/answers.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { scoreView } from "../shared/view-scorer.mjs";
import { loadAnswers, readManifest, verify } from "./answers.mjs";
import { projectInput, projects, runJudge } from "./projects.mjs";

export function mutants(data) {
  const where = (name, role, file, line) =>
    data.sites.find(
      (site) =>
        site.name === name &&
        site.role === role &&
        data.files[site.at[0]] === file &&
        (line === undefined || line === site.at[1]),
    );
  const member = data.sites.find(
    (site) => data.files[site.at[0]] === "main.zig" && site.name === "measure" && site.at[1] === 8,
  );
  const decoy = where("measure", "decl", "lib.zig", 10);
  const unknown = data.sites.find((site) => site.name === "measure" && site.unknown);
  const external = data.sites.find((site) => site.name === "expect" && !site.unknown && !site.targets.length);
  const changed = (at, replacement) => ({
    ...data,
    sites: data.sites.map((site) => (site === at ? { ...site, ...replacement } : site)),
  });
  return {
    wrongOwner: changed(member, { targets: [decoy.at] }),
    missedBinding: changed(member, { targets: [], unknown: true }),
    unresolvedAsOutside: changed(unknown, { unknown: false }),
    outsideAsProject: changed(external, { targets: [decoy.at] }),
  };
}

async function proveLists(data) {
  const uses = usesByDeclaration(data.sites);
  const sites = new Map(data.sites.map((site) => [positionKey(site.at), site]));
  const victim = data.declarations.find(({ at }) => uses.get(positionKey(at))?.length > 1);
  const probe = (mutate) => ({
    async definition(at) {
      return sites.get(positionKey(at)).targets[0] ?? null;
    },
    async references(at) {
      let refs = uses.get(positionKey(at)) ?? [];
      if (mutate && at === victim.at) refs = refs.slice(1);
      return { target: at, sites: refs, complete: true };
    },
    async rename() {
      return null;
    },
  });
  const good = await scoreView(data, probe(false));
  const bad = await scoreView(data, probe(true));
  assert.equal(good.refCounts.falseComplete, 0);
  assert.equal(bad.refCounts.falseComplete, 1);
}

async function proveRenames() {
  const files = { "main.zig": "fn value() u32 { return 7; }\ntest { if (value() != 7) return error.Bad; }\n" };
  const input = projectInput({ id: "rename-control", files, run: true });
  const prompts = (uses) => [
    {
      at: [0, 1, 4],
      name: "value",
      next: "changed",
      edits: uses.map(([line, col]) => ({
        start: [0, line, col],
        end: [0, line, col + 5],
        before: "value",
        after: "changed",
      })),
    },
  ];
  const {
    result: [groups],
  } = await runJudge("rename", [
    {
      ...input,
      renames: [
        prompts([
          [1, 4],
          [2, 12],
        ]),
        prompts([[1, 4]]),
      ],
    },
  ]);
  assert.deepEqual(
    groups.map(([{ verdict }]) => verdict),
    ["equivalent", "falseSafe"],
  );
}

if (import.meta.main) {
  const [mode, directory] = process.argv.slice(2);
  if (mode !== "--mutants")
    throw new Error("Usage: node scripts/accuracy/zig/prove-gate.mjs --mutants [answers-directory]");
  const manifest = readManifest(directory);
  const row = manifest.sets.find(({ id }) => id === "handwritten");
  const input = projectInput((await projects("-", "handwritten"))[0]);
  const original = await loadAnswers(manifest, row, input, undefined, directory);
  assert.deepEqual(verify(input, original), []);
  for (const [name, mutant] of Object.entries(mutants(original))) {
    assert.equal(verify(input, mutant).length, 1, name);
    console.log(`caught: ${name}`);
  }
  await proveLists(original);
  console.log("caught: falsely complete list omitted a proven use");
  await proveRenames();
  console.log("accepted the working rename and rejected the incomplete one");
}
