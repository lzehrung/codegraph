#!/usr/bin/env node
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { usesByDeclaration } from "../shared/answers.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { scoreView } from "../shared/view-scorer.mjs";
import { loadAnswers, readManifest, verify } from "./answers.mjs";
import { projectInput, projects, runJudge } from "./projects.mjs";

export function mutants(data) {
  const decoy = data.sites.find(({ name, declares, at }) => name === "read" && declares && at[1] === 13).at;
  const [element, unexecuted] = data.sites.filter((site) => site.name === "read" && site.reason === "phpstan-native");
  function change(match, mutate) {
    const index = data.sites.findIndex(match);
    assert.ok(index >= 0);
    const sites = [...data.sites];
    sites[index] = { ...sites[index], ...mutate };
    return { ...data, sites };
  }
  return {
    "wrong written target": change((site) => site.name === "read" && site.alternates.length, { targets: [decoy] }),
    "wrong inferred target": change((site) => site === unexecuted, {
      targets: [decoy],
    }),
    "wrong inferred alternative accepted": change((site) => site === element, {
      alternates: [decoy],
    }),
    "runtime observation laundered as certainty": change((site) => site.name === "read" && site.tentative, {
      tentative: false,
    }),
    "not reached marked outside": change((site) => site.name === "read" && site.unknown, { unknown: false }),
    "lost named argument": change((site) => site.role === "argument" && site.name === "amount", { targets: [] }),
  };
}

/** @param {"wrong" | "missing"} [inferredAnswer] */
export async function proveLists(data, omit, inferredAnswer) {
  const uses = usesByDeclaration(data.sites);
  const byAt = new Map(data.sites.map((site) => [positionKey(site.at), site]));
  const requirement = data.sites.find((site) => site.name === "read" && site.declares && site.at[1] === 5);
  const original = data.sites.find((site) => site.name === "value" && site.declares);
  const alias = data.sites.find((site) => site.name === "calculate" && site.declares);
  const inferred = data.sites.find((site) => site.name === "read" && site.reason === "phpstan-native");
  const decoy = data.sites.find((site) => site.name === "read" && site.declares && site.at[1] === 13);
  return scoreView(data, {
    async definition(at) {
      if (positionKey(at) === positionKey(alias.at)) return original.at;
      if (positionKey(at) === positionKey(inferred.at)) {
        if (inferredAnswer === "wrong") return decoy.at;
        if (inferredAnswer === "missing") return null;
      }
      return byAt.get(positionKey(at)).targets[0] ?? null;
    },
    async references(at) {
      const key = positionKey(at);
      const refs = uses.get(key) ?? [];
      if (key === positionKey(original.at)) {
        return { target: at, complete: true, sites: [...refs, alias.at, ...uses.get(positionKey(alias.at))] };
      }
      return {
        target: at,
        complete: true,
        sites: omit && positionKey(at) === positionKey(requirement.at) ? refs.slice(1) : refs,
      };
    },
    async rename() {
      return null;
    },
  });
}

function edit(file, line, column, before, after) {
  return { start: [file, line, column], end: [file, line, column + before.length], before, after };
}

async function proveRenames() {
  const input = projectInput({
    id: "rename-proof",
    files: { "main.php": "<?php\nfunction read(): int { return 17; }\nprint read();\n" },
    run: true,
    expected: "17",
  });
  const good = {
    at: [0, 2, 10],
    name: "read",
    next: "newRead",
    edits: [edit(0, 2, 10, "read", "newRead"), edit(0, 3, 7, "read", "newRead")],
  };
  const psr = projectInput({
    id: "psr4-proof",
    files: {
      "main.php": "<?php\nuse App\\Row;\nprint (new Row)->read();\n",
      "src/Row.php": "<?php namespace App; class Row { public function read(): int { return 17; } }\n",
    },
    support: { "composer.json": JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }) },
    run: true,
    expected: "17",
  });
  const psrRename = {
    at: [1, 1, 28],
    name: "Row",
    next: "Parcel",
    edits: [edit(0, 2, 9, "Row", "Parcel"), edit(0, 3, 12, "Row", "Parcel"), edit(1, 1, 28, "Row", "Parcel")],
  };
  const lexical = projectInput({
    id: "capture-proof",
    files: { "main.php": "<?php\nfunction report(int $other): int {\n    $total = 9;\n    return $other;\n}\n" },
  });
  const capture = { at: [0, 3, 5], name: "$total", next: "$other", edits: [edit(0, 3, 5, "$total", "$other")] };
  const testOutput = projectInput({
    id: "unit-output-proof",
    files: {
      "RowTest.php": `<?php
class RowTest extends \\PHPUnit\\Framework\\TestCase {
    /** @test */
    public function risky(): void {}
    /** @test */
    public function countRows(): void { print __FUNCTION__; $this->assertSame(17, 17); }
}
`,
    },
    runs: [["unit", "RowTest.php"]],
  });
  const unitRename = (line, name) => ({
    at: [0, line, 21],
    name,
    next: "renamed",
    edits: [edit(0, line, 21, name, "renamed")],
  });
  const { result } = await runJudge("rename", [
    { ...input, renames: [[good], [{ ...good, edits: good.edits.slice(0, 1) }]] },
    { ...psr, renames: [[psrRename]] },
    { ...lexical, renames: [[capture]] },
    { ...testOutput, renames: [[unitRename(4, "risky")], [unitRename(6, "countRows")]] },
  ]);
  assert.equal(result[0][0][0].verdict, "equivalent");
  assert.equal(result[0][1][0].why, "PHP program or tests changed");
  assert.match(result[1][0][0].after[2], /Class "App\\Parcel" not found/);
  assert.equal(result[2][0][0].why, "written PHP binding changed");
  assert.notEqual(result[3][0][0].verdict, "falseSafe");
  assert.equal(result[3][1][0].why, "PHP program or tests changed");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv[2], "--mutants");
  const dir = process.argv[3];
  const manifest = readManifest(dir);
  const input = projectInput(projects("-", "handwritten")[0]);
  const data = await loadAnswers(
    manifest,
    manifest.sets.find(({ id }) => id === input.id),
    input,
    undefined,
    dir,
  );
  assert.deepEqual(verify(input, data), []);
  for (const [name, mutant] of Object.entries(mutants(data))) {
    assert.equal(verify(input, mutant).length, 1, name);
    console.log(`caught: ${name}`);
  }
  const correct = await proveLists(data, false);
  assert.equal(correct.counts.wrong, 0);
  assert.equal(correct.refCounts.falseComplete, 0);
  const bad = await proveLists(data, true);
  assert.equal(bad.refCounts.falseComplete, 1);
  assert.equal(bad.counts.certainByLuck, 3);
  assert.equal((await proveLists(data, false, "wrong")).counts.wrong, 1);
  assert.equal((await proveLists(data, false, "missing")).counts.missing, 1);
  await proveRenames();
  console.log("caught: incomplete list, missing edit, PSR-4 filename, and compilation-preserving capture");
}
