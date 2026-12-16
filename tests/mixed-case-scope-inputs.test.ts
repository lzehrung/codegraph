import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentProjectSnapshot } from "../src/agent/session.js";
import { buildProjectIndex, buildProjectIndexIncremental, type BuildOptions, type BuildReport } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase, loadManifest } from "../src/indexer/build-cache.js";
import { tryLoadProjectIndexSnapshot } from "../src/indexer/build-cache/project-snapshot.js";
import { pathExists } from "../src/util/paths.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";
import {
  coldSnapshot,
  detailedEdges,
  probeAnswers,
  snapshotOf,
  writeFiles,
  type ProbeSites,
} from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();
afterEach(async () => {
  clearMemoryCache();
  await roots.cleanup();
});

const OPTIONS = { threads: 1, logLevel: "silent" } as const;

type Step = {
  name: string;
  target: string;
  stage?: Record<string, string>;
  unstage?: string;
  remove?: string;
};

type Fixture = {
  name: string;
  files: Record<string, string>;
  sites: ProbeSites;
  steps: readonly Step[];
};

function sites(
  file: string,
  line: number,
  token: string,
  declarationLine: number,
  targets: readonly string[],
): ProbeSites {
  return {
    uses: [{ file, line, token }],
    declarations: targets.map((target) => ({ file: target, line: declarationLine, token })),
    rename: false,
    detail: true,
  };
}

/** Change content, respell the index entry in both directions, then remove and restore the manifest. */
function manifestEdits(
  [listed, actual]: readonly [listed: string, actual: string],
  [original, originalTarget]: readonly [source: string, target: string],
  [edited, editedTarget]: readonly [source: string, target: string],
  absentTarget: string,
): Step[] {
  return [
    { name: "edited", stage: { [listed]: edited }, target: editedTarget },
    { name: "respelled", stage: { [actual]: edited }, unstage: listed, target: editedTarget },
    { name: "respelled back", stage: { [listed]: edited }, unstage: actual, target: editedTarget },
    { name: "deleted", remove: listed, target: absentTarget },
    { name: "restored", stage: { [listed]: original }, target: originalTarget },
  ];
}

function composer(directory: string, namespace = "Lib"): string {
  return `${JSON.stringify({ autoload: { "psr-4": { [`${namespace}\\`]: directory } } })}\n`;
}

const goMod = (module: string): string => `module ${module}\n\ngo 1.21\n`;
const goAdd = (value: number): string => `package calc\n\nfunc Add(a, b int) int { return ${value} }\n`;
const goWork = (member: string): string => `go 1.21\n\nuse (\n\t./app\n\t./${member}\n)\n`;
const goReplace = (target: string): string =>
  `${goMod("example.com/workspace")}\nrequire example.com/lib v0.0.0\nreplace example.com/lib => ../${target}\n`;
const goCaller = 'package main\n\nimport calc "example.com/lib/calc"\n\nfunc Run() int { return calc.Add(1, 2) }\n';
const goLib = goMod("example.com/lib");

const NESTED_GO = "Nested/app/main.go";
const WORKSPACE_GO = "ws/app/main.go";
const BRAVO_MANIFEST = "Ws/BRAVO/go.mod";
const SHARED_MANIFEST = "SHARED/go.mod";
const SHARED = "shared/calc/add.go";
const WORKSPACE_FALLBACK = "ws/app/calc/add.go";
const MAVEN = "<project/>\n";
const GRADLE = 'plugins { kotlin("jvm") }\n';

const FIXTURES: readonly Fixture[] = [
  {
    name: "PHP composer.json",
    files: {
      "Nested/view.php": "<?php\nuse Lib\\Gadget;\nfunction view() { return new Gadget(); }\n",
      "Nested/old/Gadget.php": "<?php\nnamespace Lib;\nclass Gadget { const VERSION = 1; }\n",
      "Nested/new/Gadget.php": "<?php\nnamespace Lib;\nclass Gadget { const VERSION = 2; }\n",
      "composer.json": composer("fallback/"),
      "fallback/Gadget.php": "<?php\nnamespace Lib;\nclass Gadget { const VERSION = 0; }\n",
      "NESTED-decoy/composer.json": composer("elsewhere/", "Decoy"),
      "NESTED-decoy/elsewhere/Gadget.php": "<?php\nnamespace Decoy;\nclass Gadget { const VERSION = 3; }\n",
    },
    sites: sites("Nested/view.php", 2, "Gadget", 3, [
      "Nested/old/Gadget.php",
      "Nested/new/Gadget.php",
      "fallback/Gadget.php",
      "NESTED-decoy/elsewhere/Gadget.php",
    ]),
    steps: [
      { name: "present", stage: { "NESTED/composer.json": composer("old/") }, target: "Nested/old/Gadget.php:3" },
      ...manifestEdits(
        ["NESTED/composer.json", "Nested/composer.json"],
        [composer("old/"), "Nested/old/Gadget.php:3"],
        [composer("new/"), "Nested/new/Gadget.php:3"],
        "fallback/Gadget.php:3",
      ),
    ],
  },
  {
    name: "Go replace in go.mod",
    files: {
      "go.mod": goLib,
      "calc/add.go": goAdd(0),
      [NESTED_GO]: goCaller,
      "old/go.mod": goLib,
      "old/calc/add.go": goAdd(1),
      "new/go.mod": goLib,
      "new/calc/add.go": goAdd(2),
      "NESTED-decoy/go.mod": goLib,
      "NESTED-decoy/calc/add.go": goAdd(3),
    },
    sites: sites(NESTED_GO, 5, "Add", 3, [
      "old/calc/add.go",
      "new/calc/add.go",
      "calc/add.go",
      "NESTED-decoy/calc/add.go",
    ]),
    steps: [
      { name: "present", stage: { "NESTED/go.mod": goReplace("old") }, target: "old/calc/add.go:3" },
      ...manifestEdits(
        ["NESTED/go.mod", "Nested/go.mod"],
        [goReplace("old"), "old/calc/add.go:3"],
        [goReplace("new"), "new/calc/add.go:3"],
        "calc/add.go:3",
      ),
    ],
  },
  {
    name: "Go workspace member",
    files: {
      "go.mod": goMod("example.com/outside"),
      "ws/app/go.mod": goMod("example.com/app"),
      [WORKSPACE_GO]: goCaller,
      "ws/alpha/go.mod": goLib,
      "ws/alpha/calc/add.go": goAdd(1),
      "ws/bravo/calc/add.go": goAdd(2),
      "WS-decoy/go.work": "go 1.21\n\nuse ./bravo\n",
      "WS-decoy/bravo/go.mod": goLib,
      "WS-decoy/bravo/calc/add.go": goAdd(3),
    },
    sites: sites(WORKSPACE_GO, 5, "Add", 3, [
      "ws/alpha/calc/add.go",
      "ws/bravo/calc/add.go",
      "WS-decoy/bravo/calc/add.go",
    ]),
    steps: [
      {
        name: "present",
        stage: { "WS/go.work": goWork("alpha"), [BRAVO_MANIFEST]: goLib },
        target: "ws/alpha/calc/add.go:3",
      },
      { name: "switch to bravo", stage: { "WS/go.work": goWork("bravo") }, target: "ws/bravo/calc/add.go:3" },
      {
        name: "member respelled",
        stage: { "ws/bravo/go.mod": goLib },
        unstage: BRAVO_MANIFEST,
        target: "ws/bravo/calc/add.go:3",
      },
      {
        name: "member respelled back",
        stage: { [BRAVO_MANIFEST]: goLib },
        unstage: "ws/bravo/go.mod",
        target: "ws/bravo/calc/add.go:3",
      },
      { name: "member deleted", remove: BRAVO_MANIFEST, target: "not_found" },
      { name: "member restored", stage: { [BRAVO_MANIFEST]: goLib }, target: "ws/bravo/calc/add.go:3" },
      { name: "member edited", stage: { [BRAVO_MANIFEST]: goMod("example.com/renamed") }, target: "not_found" },
      { name: "member edit restored", stage: { [BRAVO_MANIFEST]: goLib }, target: "ws/bravo/calc/add.go:3" },
    ],
  },
  {
    name: "Go sibling workspace member (#693)",
    files: {
      "ws/go.work": 'go 1.21\n\nuse "../shared"\n',
      "ws/app/go.mod": goLib,
      [WORKSPACE_GO]: goCaller,
      [SHARED]: goAdd(1),
      [WORKSPACE_FALLBACK]: goAdd(2),
      "other/calc/add.go": goAdd(3),
      "SHARED-decoy/go.mod": goLib,
      "SHARED-decoy/calc/add.go": goAdd(4),
    },
    sites: sites(WORKSPACE_GO, 5, "Add", 3, [
      SHARED,
      WORKSPACE_FALLBACK,
      "other/calc/add.go",
      "SHARED-decoy/calc/add.go",
    ]),
    steps: [
      { name: "present", stage: { [SHARED_MANIFEST]: goLib }, target: `${SHARED}:3` },
      ...manifestEdits(
        [SHARED_MANIFEST, "shared/go.mod"],
        [goLib, `${SHARED}:3`],
        [goReplace("other"), "other/calc/add.go:3"],
        `${WORKSPACE_FALLBACK}:3`,
      ),
    ],
  },
  {
    name: "Java pom.xml",
    files: {
      "app/src/main/java/app/Use.java":
        "package app;\nimport lib.Helper;\npublic class Use { int run() { return Helper.ping(); } }\n",
      "lib/pom.xml": MAVEN,
      "lib/src/main/java/lib/Helper.java":
        "package lib;\npublic class Helper { public static int ping() { return 1; } }\n",
      "APP-decoy/pom.xml": MAVEN,
      "APP-decoy/src/main/java/other/Helper.java":
        "package other;\npublic class Helper { public static int ping() { return 2; } }\n",
    },
    sites: sites("app/src/main/java/app/Use.java", 3, "ping", 2, [
      "lib/src/main/java/lib/Helper.java",
      "APP-decoy/src/main/java/other/Helper.java",
    ]),
    steps: [
      { name: "present", stage: { "APP/pom.xml": MAVEN }, target: "not_found" },
      ...manifestEdits(
        ["APP/pom.xml", "app/pom.xml"],
        [MAVEN, "not_found"],
        ["<project><name>App</name></project>\n", "not_found"],
        "lib/src/main/java/lib/Helper.java:2",
      ),
    ],
  },
  {
    name: "Kotlin build.gradle.kts",
    files: {
      "app/Main.kt":
        "package app\nimport lib.Helper\nfun main(): Int {\n  val helper: Helper = Helper()\n  return helper.ping()\n}\n",
      "lib/build.gradle.kts": GRADLE,
      "lib/Helper.kt": "package lib\nclass Helper { fun ping(): Int = 1 }\n",
      "APP-decoy/build.gradle.kts": GRADLE,
      "APP-decoy/Helper.kt": "package other\nclass Helper { fun ping(): Int = 2 }\n",
    },
    sites: sites("app/Main.kt", 5, "ping", 2, ["lib/Helper.kt", "APP-decoy/Helper.kt"]),
    steps: [
      { name: "present", stage: { "APP/build.gradle.kts": GRADLE }, target: "not_found" },
      ...manifestEdits(
        ["APP/build.gradle.kts", "app/build.gradle.kts"],
        [GRADLE, "not_found"],
        [`${GRADLE}\nversion = "1.0"\n`, "not_found"],
        "lib/Helper.kt:2",
      ),
    ],
  },
];

/** Git must keep the listed spelling even though both paths name the same file. */
async function applyStep(root: string, step: Step, listed: Set<string>): Promise<void> {
  const retired = step.remove ?? step.unstage;
  if (retired) {
    runGit(root, ["update-index", "--force-remove", "--", retired]);
    listed.delete(retired);
  }
  if (step.remove) await fsp.unlink(path.join(root, step.remove));
  if (step.stage) {
    await writeFiles(root, step.stage);
    for (const file of Object.keys(step.stage)) {
      const blob = runGit(root, ["hash-object", "-w", "--", file]);
      runGit(root, ["update-index", "--add", "--cacheinfo", `100644,${blob},${file}`]);
      listed.add(file);
    }
  }
  runGit(root, ["commit", "-qm", step.name]);
  expect(runGit(root, ["ls-files", "--cached"]).split("\n"), step.name).toEqual([...listed].sort());
}

async function answers(root: string, snapshot: AgentProjectSnapshot, probe: ProbeSites) {
  return {
    ...(await probeAnswers(root, snapshot, probe)),
    instantiates: detailedEdges(root, snapshot.symbolGraph, "instantiates"),
  };
}

describe.each(FIXTURES)("$name with mixed-case Git paths", (fixture) => {
  it.for(["memory", "disk"] as const)("keeps the listed scope (%s)", async (cache, test) => {
    const root = await fsp.realpath(await roots.create("cg-scope-case-"));
    const caseProbe = path.join(root, "case-probe");
    await fsp.writeFile(caseProbe, "");
    if (!(await pathExists(path.join(root, "CASE-PROBE")))) test.skip("Needs a case-insensitive volume.");
    await fsp.unlink(caseProbe);
    await writeFiles(root, fixture.files);
    runGit(root, ["init", "-q"]);
    runGit(root, ["config", "core.autocrlf", "false"]);
    runGit(root, ["config", "core.ignorecase", "true"]);
    runGit(root, ["add", "-A"]);

    const options: BuildOptions = { ...OPTIONS, cache };
    const listed = new Set(Object.keys(fixture.files));
    for (const [stepIndex, step] of fixture.steps.entries()) {
      await applyStep(root, step, listed);
      const index = stepIndex
        ? await buildProjectIndexIncremental(root, options)
        : await buildProjectIndex(root, options);
      const cold = await answers(root, await coldSnapshot(root, OPTIONS), fixture.sites);
      expect(
        cold.gotos.map((site) => site.replace(/:\d+$/, "")),
        step.name,
      ).toEqual([step.target]);
      expect
        .soft(await answers(root, await snapshotOf(root, index), fixture.sites), `${step.name}: update`)
        .toEqual(cold);

      if (cache === "disk") {
        clearMemoryCache();
        closeDiskCacheDatabase(root, options);
        const manifest = await loadManifest(root, options);
        if (!manifest) throw new Error("Expected a published manifest.");
        const reopened = await tryLoadProjectIndexSnapshot(
          root,
          options,
          new Map(Object.entries(manifest.files)),
          undefined,
          index.resolverConfigInputs?.signature,
          manifest.resolverEnvironmentFingerprint,
        );
        closeDiskCacheDatabase(root, options);
        expect.soft(reopened, `${step.name}: disk snapshot hydrates its generation`).not.toBeNull();
        if (reopened) {
          expect
            .soft(await answers(root, await snapshotOf(root, reopened.index), fixture.sites), `${step.name}: reopen`)
            .toEqual(cold);
        }
      }
      const report: BuildReport = { timings: {} };
      const clean = await buildProjectIndexIncremental(root, { ...options, report });
      if (cache === "disk") {
        expect.soft(report.files?.parsed ?? 0, `${step.name}: clean update extracts no source`).toBe(0);
      }
      expect
        .soft(await answers(root, await snapshotOf(root, clean), fixture.sites), `${step.name}: clean`)
        .toEqual(cold);
    }
  });
});
