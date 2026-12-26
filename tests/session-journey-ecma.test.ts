import { it } from "vitest";
import { ask, rename, runJourney, type KnownFinding } from "./helpers/session-journey.js";

const imports = (into: string) =>
  JSON.stringify({
    name: "journey-package",
    type: "module",
    exports: { "./selected": `./${into}.ts` },
    imports: { "#selected": `./${into}.ts` },
  });
const paths = (into: string) =>
  JSON.stringify({ compilerOptions: { module: "NodeNext", baseUrl: ".", paths: { "@picked": [`./${into}.ts`] } } });
const providers = (value: number) =>
  `export function pathChoice() { return ${value}; }\nexport function exportChoice() { return ${value}; }\nexport function importChoice() { return ${value}; }\n`;
const main = `import { pathChoice } from "@picked";
import { exportChoice } from "journey-package/selected";
import { importChoice } from "#selected";
export function page() {
  return pathChoice() + exportChoice() + importChoice();
}
`;
const vue = `<script setup lang="ts">
import { pathChoice } from "@picked";
</script>
<template><div>{{ pathChoice() }}</div></template>
`;
const svelte = `<script lang="ts">
import { pathChoice } from "@picked";
export function fromSvelte() { return pathChoice(); }
</script>
`;

function page(alias: string, manifest: string, changed: string[], embedded = false) {
  const references = [`${alias}.ts:1:17`, "main.ts:1:10", "main.ts:5:10"];
  if (embedded) references.push("Panel.vue:2:10", "Panel.vue:4:19", "Tile.svelte:2:10", "Tile.svelte:3:39");
  return [
    ask("goto", "main.ts:5:25", `function exportChoice @ ${manifest}.ts:2:17`),
    ask("goto", "main.ts:5:42", `function importChoice @ ${manifest}.ts:3:17`),
    ask("goto", "main.ts:5:10", `function pathChoice @ ${alias}.ts:1:17`),
    ask("refs", `${alias}.ts:1:17`, "coverage:complete", ...references),
    rename(`${alias}.ts::pathChoice`, "return", "unsafe", "conflict:invalid_identifier"),
    ask(
      "callers",
      `${alias}.ts::pathChoice`,
      "main.ts::page @ main.ts:5:10",
      ...(embedded ? ["Tile.svelte::fromSvelte @ Tile.svelte:3:39"] : []),
    ),
    ask("search", "page", "main.ts:4:17"),
    ask("impact", "WORKTREE", ...changed.map((file) => `changed:${file}`)),
    ask(
      "graph",
      "main.ts::page",
      `${alias}.ts::pathChoice @ main.ts:5:10`,
      `${manifest}.ts::exportChoice @ main.ts:5:25`,
      `${manifest}.ts::importChoice @ main.ts:5:42`,
    ),
    ...(embedded
      ? [
          ask("goto", "Panel.vue:4:19", `function pathChoice @ ${alias}.ts:1:17`),
          ask("goto", "Tile.svelte:3:39", `function pathChoice @ ${alias}.ts:1:17`),
          ask("graph", "Tile.svelte::fromSvelte", `${alias}.ts::pathChoice @ Tile.svelte:3:39`),
        ]
      : []),
  ];
}

function ecmaGaps(mode: "off" | "rust"): KnownFinding[] {
  const embedded = "embedded script joins family";
  const lostMaps = new Map([[embedded, "second"]]);
  if (mode === "off") {
    lostMaps.set("initial package maps", "first");
    lostMaps.set("ignored package retarget", "first");
    lostMaps.set("watch reports package change", "first");
    lostMaps.set("paths retarget", "second");
  }
  const findings: KnownFinding[] = [...lostMaps].flatMap(([step, alias]) => [
    {
      step,
      query: "goto main.ts:5:25",
      got: ["not_found"],
      because: "The TypeScript engine does not resolve this self-package export.",
    },
    {
      step,
      query: "goto main.ts:5:42",
      got: ["not_found"],
      because: "The TypeScript engine does not resolve this package imports alias.",
    },
    {
      step,
      query: "graph main.ts::page",
      got: [`${alias}.ts::pathChoice @ main.ts:5:10`],
      because: "The package map calls are missing because neither import resolves.",
    },
  ]);
  findings.push(
    {
      step: embedded,
      query: "goto Panel.vue:4:19",
      got: ["not_found"],
      because: "The Vue template expression is not navigable even though the script import resolves.",
    },
    {
      step: embedded,
      query: "refs second.ts:1:17",
      got: [
        "coverage:partial",
        "reason:unaccounted_occurrence",
        "unaccounted:Panel.vue:4:19",
        "second.ts:1:17",
        "main.ts:1:10",
        "main.ts:5:10",
        "Panel.vue:2:10",
        "Tile.svelte:2:10",
        "Tile.svelte:3:39",
      ],
      because: "Vue's template call is reported as doubt, not a proven use.",
    },
  );
  if (mode === "rust") {
    for (const client of ["library", "stdio"] as const) {
      const stale = {
        step: "ignored package retarget",
        client,
        kind: "false-fresh",
        because: "The live session vouches for the old ignore-listed package map without a file event.",
      } as const;
      findings.push(
        { ...stale, query: "goto main.ts:5:25", got: ["function exportChoice @ first.ts:2:17"] },
        { ...stale, query: "goto main.ts:5:42", got: ["function importChoice @ first.ts:3:17"] },
        {
          ...stale,
          query: "graph main.ts::page",
          got: [
            "first.ts::pathChoice @ main.ts:5:10",
            "first.ts::exportChoice @ main.ts:5:25",
            "first.ts::importChoice @ main.ts:5:42",
          ],
        },
      );
    }
  }
  return findings;
}

it("ECMA: ignored package maps, paths, and embedded scripts", async () => {
  await runJourney({
    files: {
      ".gitignore": "package.json\n",
      "package.json": imports("first"),
      "tsconfig.json": paths("first"),
      "first.ts": providers(1),
      "second.ts": providers(2),
      "main.ts": main,
    },
    families: { js: { files: 3 } },
    steps: [
      { name: "initial package maps", ask: page("first", "first", []) },
      {
        name: "ignored package retarget",
        write: { "package.json": imports("second") },
        unreported: true,
        ask: page("first", "second", []),
      },
      { name: "watch reports package change", notify: ["package.json"], ask: page("first", "second", []) },
      {
        name: "paths retarget",
        write: { "tsconfig.json": paths("second") },
        ask: page("second", "second", ["tsconfig.json"]),
      },
      {
        name: "embedded script joins family",
        write: { "Panel.vue": vue, "Tile.svelte": svelte },
        families: { js: { files: 5, fallback: "shared-family" } },
        ask: page("second", "second", ["tsconfig.json"], true),
      },
    ],
    findings: ecmaGaps,
  });
}, 80_000);
