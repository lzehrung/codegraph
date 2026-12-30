import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSession, type AgentProjectSnapshot } from "../src/agent/session.js";
import { engineChoice } from "../src/engine/choice.js";
import {
  buildGraphDelta,
  buildProjectIndexFromFiles,
  buildProjectIndexIncremental,
  findReferences,
  type ProjectIndex,
} from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import * as scopeManifestModule from "../src/indexer/build-cache/scope-manifests.js";
import {
  createScopeInputs,
  differsOnlyInScopeManifests,
  isScopeManifest,
  listIndexManifestFiles,
  scopeManifestIdentityOf,
  withScopeManifestIdentity,
  type ScopeInputs,
} from "../src/indexer/build-cache/scope-manifests.js";
import * as buildWorkers from "../src/indexer/build-workers.js";
import type { BuildOptions } from "../src/indexer/types.js";
import {
  createPathContext,
  isFileIdentityCaseInsensitive,
  normalizePath,
  resetFileIdentityCaseSensitivityForTests,
} from "../src/util/paths.js";
import { spyOnDetailedGraphBuilds } from "./helpers/detailed-graph-builds.js";
import { detailedSidecarPath } from "./helpers/detailed-sidecar.js";
import { useTypeScriptEngine } from "./helpers/engine.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";
import {
  WARM_BUILDS,
  coldSnapshot,
  definitionLocation,
  detailedEdges,
  moveFile,
  probeAnswers,
  requestAt,
  snapshotOf,
  warmBuildsWith,
  warmMatchingCold,
  writeFiles,
  type CheckedBuild,
  type ProbedAnswers,
  type ProbeSites,
  type Site,
  type WarmBuild,
} from "./helpers/warm-builds.js";
import { columnOf } from "./languages/callable-consumer-fixtures.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  vi.restoreAllMocks();
  await roots.cleanup();
});

const SETTINGS = { threads: 1, logLevel: "silent" } as const;
const scopedJvm = (language: string): boolean => engineChoice().isRust && /^(?:java|kotlin)$/i.test(language);

/** What an agent session does on a start: it plans the file list from the manifest, then updates from it. */
const SESSION_UPDATE: WarmBuild = {
  name: "agent session update",
  build: async (root, report) => {
    const session = createAgentSession({ root, buildOptions: { ...SETTINGS, cache: "disk", report } });
    return (await session.loadProject({ symbolGraph: "skip" })).index;
  },
};
const [MEMORY_UPDATE, MEMORY_FULL, DISK_UPDATE, DISK_FULL] = WARM_BUILDS as readonly [
  WarmBuild,
  WarmBuild,
  WarmBuild,
  WarmBuild,
];
const EVERY_BUILD: readonly WarmBuild[] = [MEMORY_UPDATE, MEMORY_FULL, DISK_UPDATE, DISK_FULL, SESSION_UPDATE];

/** A disk update that opens the cache database again, as a new process does, after each step closed it. */
const REOPENED_DISK_UPDATE: WarmBuild = {
  name: "disk update after closing the cache database",
  build: async (root, report) => {
    closeDiskCacheDatabase(root);
    return await buildProjectIndexIncremental(root, { ...SETTINGS, cache: "disk", report });
  },
};

type Discovery = "git tracked" | "git untracked" | "no git";

/** Each way of listing the project, with the warm builds that run for it. */
const RUNS: ReadonlyArray<{ discovery: Discovery; builds: readonly WarmBuild[] }> = [
  { discovery: "git tracked", builds: EVERY_BUILD },
  { discovery: "git untracked", builds: [MEMORY_FULL, DISK_UPDATE, SESSION_UPDATE] },
  { discovery: "no git", builds: [MEMORY_UPDATE, DISK_UPDATE, DISK_FULL] },
];

/** A project whose files are committed, listed by Git as untracked, or in no repository at all. */
async function createProject(files: Record<string, string>, discovery: Discovery): Promise<string> {
  // The long form of the path, which the index reports, so project-relative paths compare on every platform.
  const root = await fsp.realpath(await roots.create("cg-scope-manifest-warm-"));
  await writeFiles(root, files);
  if (discovery === "no git") return root;
  runGit(root, ["init", "-q"]);
  if (discovery === "git tracked") {
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-qm", "seed"]);
  }
  return root;
}

/** An importer's use of a declaration in another file. */
type Use = { site: Site; declaration: string; declarationSite: Site };

type Step = {
  name: string;
  /** Files to write, then files to delete, before the build. */
  write?: Record<string, string>;
  remove?: readonly string[];
  /** The uses that resolve after the step; every other use of the fixture resolves to nothing. */
  resolved: readonly string[];
  /** Source files that the step must not extract again: no manifest that governs them changed. */
  untouched: readonly string[];
  /** Source files that the step must extract again although none of their uses resolves differently. */
  extractedAgain?: readonly string[];
};

type Fixture = {
  language: string;
  files: Record<string, string>;
  uses: Record<string, Use>;
  /** The uses that resolve before the first step. */
  seeded: readonly string[];
  steps: readonly Step[];
  /** Each listing also checks a disk update that reopens the cache database before every build. */
  reopensDatabase?: true;
  gitTrackedTimeout?: number;
};

function composer(prefix: string, directory: string): string {
  return `${JSON.stringify({ autoload: { "psr-4": { [`${prefix}\\`]: directory } } }, null, 1)}\n`;
}

const goMod = (module: string): string => `module ${module}\n\ngo 1.21\n`;

const JAVA_USE = "mod-a/src/main/java/com/acme/a/Use.java";
const JAVA_ALPHA = "mod-a/src/main/java/com/acme/a/Alpha.java";
const JAVA_BETA = "mod-b/src/main/java/com/acme/a/Beta.java";
const KOTLIN_MAIN = "app/src/main/kotlin/app/Main.kt";
const KOTLIN_HELPER = "lib/src/main/kotlin/lib/Helper.kt";
const JAVA_STATIC_USE = "app/src/main/java/app/Use.java";
const JAVA_LIB_HELPER = "lib/src/main/java/lib/Helper.java";
const javaHelper = (pkg: string, value: number): string =>
  `package ${pkg};\npublic class Helper { public static int ping() { return ${value}; } }\n`;
const ping = (file: string, line: number): Site => ({ file, line, token: "ping" });
const GO_SOURCES = ["cmd/tool/main.go", "main.go", "tools/inner/i.go", "tools/t.go", "util/a.go"];

const FIXTURES: readonly Fixture[] = [
  {
    language: "PHP",
    files: {
      "composer.json": composer("App", "src/"),
      "src/Models/User.php": "<?php\nnamespace App\\Models;\nclass User {}\n",
      "public/index.php": "<?php\nuse App\\Models\\User;\n$u = new User();\n",
      "lib/composer.json": composer("Lib", "classes/"),
      "lib/classes/Util.php": "<?php\nnamespace Lib;\nclass Util {}\n",
      "lib/main.php": "<?php\nuse Lib\\Util;\n$u = new Util();\n",
      // Imports lib's class through its own composer.json, so a change to lib's manifest must not extract it again.
      "tools/composer.json": composer("Lib", "../lib/classes/"),
      "tools/tool.php": "<?php\nuse Lib\\Util;\n$t = new Util();\n",
    },
    // A `use` statement names its class only while the governing composer.json maps the namespace to its file.
    uses: {
      app: {
        site: { file: "public/index.php", line: 2, token: "User" },
        declaration: "src/Models/User.php:3",
        declarationSite: { file: "src/Models/User.php", line: 3, token: "User" },
      },
      lib: {
        site: { file: "lib/main.php", line: 2, token: "Util" },
        declaration: "lib/classes/Util.php:3",
        declarationSite: { file: "lib/classes/Util.php", line: 3, token: "Util" },
      },
      tool: {
        site: { file: "tools/tool.php", line: 2, token: "Util" },
        declaration: "lib/classes/Util.php:3",
        declarationSite: { file: "lib/classes/Util.php", line: 3, token: "Util" },
      },
    },
    seeded: ["app", "lib", "tool"],
    steps: [
      {
        name: "delete the nested composer.json",
        remove: ["lib/composer.json"],
        resolved: ["app", "tool"],
        untouched: ["public/index.php", "src/Models/User.php", "tools/tool.php"],
      },
      {
        name: "restore it",
        write: { "lib/composer.json": composer("Lib", "classes/") },
        resolved: ["app", "lib", "tool"],
        untouched: ["public/index.php", "src/Models/User.php", "tools/tool.php"],
      },
      {
        name: "point its psr-4 prefix at another directory",
        write: { "lib/composer.json": composer("Lib", "other/") },
        resolved: ["app", "tool"],
        untouched: ["public/index.php", "src/Models/User.php", "tools/tool.php"],
      },
      {
        name: "point it back",
        write: { "lib/composer.json": composer("Lib", "classes/") },
        resolved: ["app", "lib", "tool"],
        untouched: ["public/index.php", "src/Models/User.php", "tools/tool.php"],
      },
      // Every PHP file below the root composer.json reads it, through its own composer.json or as the manifest above.
      {
        name: "point the root psr-4 prefix at a missing directory",
        write: { "composer.json": composer("App", "nowhere/") },
        resolved: ["lib", "tool"],
        untouched: [],
        extractedAgain: ["lib/main.php", "tools/tool.php"],
      },
      {
        name: "point it back",
        write: { "composer.json": composer("App", "src/") },
        resolved: ["app", "lib", "tool"],
        untouched: [],
      },
    ],
  },
  {
    // A package's composer.json maps only its own namespace, so its importer reaches a sibling package's class through
    // a composer.json above it: the root one, or one added between them.
    language: "PHP manifests above the governing one",
    files: {
      "composer.json": composer("Lib", "src/Lib/"),
      "src/Lib/Support/Arr.php": "<?php\nnamespace Lib\\Support;\nclass Arr {}\n",
      "src/Lib/Cache/composer.json": composer("Lib\\Cache", ""),
      "src/Lib/Cache/Item.php": "<?php\nnamespace Lib\\Cache;\nclass Item {}\n",
      "src/Lib/Cache/Store.php":
        "<?php\nuse Lib\\Support\\Arr;\nuse Lib\\Cache\\Item;\n$a = new Arr();\n$i = new Item();\n",
      "packages/queue/composer.json": composer("Queue", "src/"),
      "packages/queue/src/Job.php": "<?php\nnamespace Queue;\nclass Job {}\n",
      "packages/queue/run.php": "<?php\nuse Queue\\Job;\n$j = new Job();\n",
    },
    uses: {
      sibling: {
        site: { file: "src/Lib/Cache/Store.php", line: 2, token: "Arr" },
        declaration: "src/Lib/Support/Arr.php:3",
        declarationSite: { file: "src/Lib/Support/Arr.php", line: 3, token: "Arr" },
      },
      own: {
        site: { file: "src/Lib/Cache/Store.php", line: 3, token: "Item" },
        declaration: "src/Lib/Cache/Item.php:3",
        declarationSite: { file: "src/Lib/Cache/Item.php", line: 3, token: "Item" },
      },
      queue: {
        site: { file: "packages/queue/run.php", line: 2, token: "Job" },
        declaration: "packages/queue/src/Job.php:3",
        declarationSite: { file: "packages/queue/src/Job.php", line: 3, token: "Job" },
      },
    },
    seeded: ["sibling", "own", "queue"],
    reopensDatabase: true,
    // Ten paired builds in a Git repository can exceed 30 s on a loaded Windows runner.
    gitTrackedTimeout: 120_000,
    steps: [
      {
        name: "point the root psr-4 prefix at a missing directory",
        write: { "composer.json": composer("Lib", "nowhere/") },
        resolved: ["own", "queue"],
        untouched: [],
        extractedAgain: ["packages/queue/run.php"],
      },
      {
        name: "point it back",
        write: { "composer.json": composer("Lib", "src/Lib/") },
        resolved: ["sibling", "own", "queue"],
        untouched: [],
      },
      {
        name: "add a composer.json between the package and the root that maps the sibling namespace",
        write: { "src/Lib/composer.json": composer("Lib\\Support", "Support/") },
        resolved: ["sibling", "own", "queue"],
        untouched: ["packages/queue/run.php", "packages/queue/src/Job.php"],
        extractedAgain: ["src/Lib/Cache/Store.php"],
      },
      {
        name: "delete the root composer.json, which the one between them now stands in for",
        remove: ["composer.json"],
        resolved: ["sibling", "own", "queue"],
        untouched: [],
        extractedAgain: ["src/Lib/Cache/Store.php"],
      },
      {
        name: "delete the composer.json between them",
        remove: ["src/Lib/composer.json"],
        resolved: ["own", "queue"],
        untouched: ["packages/queue/run.php", "packages/queue/src/Job.php"],
      },
      {
        name: "restore the root composer.json",
        write: { "composer.json": composer("Lib", "src/Lib/") },
        resolved: ["sibling", "own", "queue"],
        untouched: [],
      },
      {
        name: "point the package composer.json at another namespace, which leaves its own class to the root",
        write: { "src/Lib/Cache/composer.json": composer("Other", "") },
        resolved: ["sibling", "own", "queue"],
        untouched: ["packages/queue/run.php", "packages/queue/src/Job.php", "src/Lib/Support/Arr.php"],
        extractedAgain: ["src/Lib/Cache/Store.php"],
      },
      {
        name: "delete the package composer.json",
        remove: ["src/Lib/Cache/composer.json"],
        resolved: ["sibling", "own", "queue"],
        untouched: ["packages/queue/run.php", "packages/queue/src/Job.php", "src/Lib/Support/Arr.php"],
        extractedAgain: ["src/Lib/Cache/Store.php"],
      },
      {
        name: "restore it",
        write: { "src/Lib/Cache/composer.json": composer("Lib\\Cache", "") },
        resolved: ["sibling", "own", "queue"],
        untouched: ["packages/queue/run.php", "packages/queue/src/Job.php", "src/Lib/Support/Arr.php"],
      },
    ],
  },
  {
    language: "Java",
    files: {
      "mod-a/pom.xml": "<project/>\n",
      [JAVA_ALPHA]: "package com.acme.a;\npublic class Alpha {}\n",
      [JAVA_USE]: "package com.acme.a;\nimport com.acme.a.*;\npublic class Use { Alpha a; Beta b; }\n",
      "mod-b/pom.xml": "<project/>\n",
      [JAVA_BETA]: "package com.acme.a;\npublic class Beta {}\n",
    },
    uses: {
      alpha: {
        site: { file: JAVA_USE, line: 3, token: "Alpha" },
        declaration: `${JAVA_ALPHA}:2`,
        declarationSite: { file: JAVA_ALPHA, line: 2, token: "Alpha" },
      },
      // The other module's file of the package is outside mod-a's build until mod-a has no build file.
      beta: {
        site: { file: JAVA_USE, line: 3, token: "Beta" },
        declaration: `${JAVA_BETA}:2`,
        declarationSite: { file: JAVA_BETA, line: 2, token: "Beta" },
      },
    },
    seeded: ["alpha"],
    steps: [
      { name: "delete mod-a/pom.xml", remove: ["mod-a/pom.xml"], resolved: ["alpha", "beta"], untouched: [JAVA_BETA] },
      {
        name: "add a Gradle build file to mod-a",
        write: { "mod-a/build.gradle": "\n" },
        resolved: ["alpha"],
        untouched: [JAVA_BETA],
      },
      {
        name: "replace it with a Gradle settings file",
        write: { "mod-a/settings.gradle": "\n" },
        remove: ["mod-a/build.gradle"],
        resolved: ["alpha"],
        untouched: [JAVA_ALPHA, JAVA_USE, JAVA_BETA],
      },
      {
        name: "edit the settings file",
        write: { "mod-a/settings.gradle": "rootProject.name = 'a'\n" },
        resolved: ["alpha"],
        untouched: [JAVA_ALPHA, JAVA_USE, JAVA_BETA],
      },
      { name: "delete it", remove: ["mod-a/settings.gradle"], resolved: ["alpha", "beta"], untouched: [JAVA_BETA] },
      {
        name: "restore mod-a/pom.xml",
        write: { "mod-a/pom.xml": "<project/>\n" },
        resolved: ["alpha"],
        untouched: [JAVA_BETA],
      },
    ],
  },
  {
    language: "Kotlin",
    files: {
      "app/build.gradle.kts": 'plugins { kotlin("jvm") }\n',
      [KOTLIN_MAIN]: "package app\nimport lib.Helper\nfun main() { Helper().run() }\n",
      "lib/build.gradle.kts": 'plugins { kotlin("jvm") }\n',
      [KOTLIN_HELPER]: "package lib\nclass Helper { fun run() {} }\n",
    },
    uses: {
      helper: {
        site: { file: KOTLIN_MAIN, line: 3, token: "Helper" },
        declaration: `${KOTLIN_HELPER}:2`,
        declarationSite: { file: KOTLIN_HELPER, line: 2, token: "Helper" },
      },
    },
    seeded: [],
    steps: [
      {
        name: "delete app/build.gradle.kts",
        remove: ["app/build.gradle.kts"],
        resolved: ["helper"],
        untouched: ["lib/build.gradle.kts", KOTLIN_HELPER],
      },
      {
        name: "add a Gradle settings script to app",
        write: { "app/settings.gradle.kts": 'rootProject.name = "app"\n' },
        resolved: [],
        untouched: ["lib/build.gradle.kts", KOTLIN_HELPER],
      },
      {
        name: "delete it",
        remove: ["app/settings.gradle.kts"],
        resolved: ["helper"],
        untouched: ["lib/build.gradle.kts", KOTLIN_HELPER],
      },
      {
        name: "restore app/build.gradle.kts",
        write: { "app/build.gradle.kts": 'plugins { kotlin("jvm") }\n' },
        resolved: [],
        untouched: ["lib/build.gradle.kts", KOTLIN_HELPER],
      },
    ],
  },
  {
    language: "Go",
    files: {
      "go.mod": goMod("example.com/app"),
      "main.go": 'package main\n\nimport "example.com/app/util"\n\nfunc main() { util.Run() }\n',
      "util/a.go": "package util\n\nfunc Run() {}\n",
      "cmd/tool/main.go": 'package main\n\nimport "example.com/tools/inner"\n\nfunc main() { inner.I() }\n',
      "tools/go.mod": goMod("example.com/tools"),
      "tools/t.go": 'package tools\n\nimport "example.com/tools/inner"\n\nfunc T() { inner.I() }\n',
      "tools/inner/i.go": "package inner\n\nfunc I() {}\n",
    },
    uses: {
      app: {
        site: { file: "main.go", line: 5, token: "Run" },
        declaration: "util/a.go:3",
        declarationSite: { file: "util/a.go", line: 3, token: "Run" },
      },
      tools: {
        site: { file: "tools/t.go", line: 5, token: "I" },
        declaration: "tools/inner/i.go:3",
        declarationSite: { file: "tools/inner/i.go", line: 3, token: "I" },
      },
      // The root module reaches the tools module only through a workspace that uses both.
      workspace: {
        site: { file: "cmd/tool/main.go", line: 5, token: "I" },
        declaration: "tools/inner/i.go:3",
        declarationSite: { file: "tools/inner/i.go", line: 3, token: "I" },
      },
    },
    seeded: ["app", "tools"],
    steps: [
      {
        name: "delete the root go.mod",
        remove: ["go.mod"],
        resolved: ["tools"],
        untouched: ["tools/inner/i.go", "tools/t.go"],
      },
      {
        name: "restore it",
        write: { "go.mod": goMod("example.com/app") },
        resolved: ["app", "tools"],
        untouched: ["tools/inner/i.go", "tools/t.go"],
      },
      {
        name: "rename the root module",
        write: { "go.mod": goMod("example.com/renamed") },
        resolved: ["tools"],
        untouched: ["tools/inner/i.go", "tools/t.go"],
      },
      {
        name: "rename it back",
        write: { "go.mod": goMod("example.com/app") },
        resolved: ["app", "tools"],
        untouched: ["tools/inner/i.go", "tools/t.go"],
      },
      {
        name: "delete tools/go.mod",
        remove: ["tools/go.mod"],
        resolved: ["app"],
        untouched: ["cmd/tool/main.go", "main.go", "util/a.go"],
      },
      {
        name: "restore it",
        write: { "tools/go.mod": goMod("example.com/tools") },
        resolved: ["app", "tools"],
        untouched: ["cmd/tool/main.go", "main.go", "util/a.go"],
      },
      {
        name: "add a go.work that uses both modules",
        write: { "go.work": "go 1.21\n\nuse (\n\t.\n\t./tools\n)\n" },
        resolved: ["app", "tools", "workspace"],
        untouched: [],
      },
      {
        name: "rename the tools module the workspace reads",
        write: { "tools/go.mod": goMod("example.com/kit") },
        resolved: ["app"],
        untouched: [],
      },
      {
        name: "rename it back",
        write: { "tools/go.mod": goMod("example.com/tools") },
        resolved: ["app", "tools", "workspace"],
        untouched: [],
      },
      // While a module of the workspace declares a module, the resolver reads no other go.mod.
      {
        name: "use only the root module in the go.work",
        write: { "go.work": "go 1.21\n\nuse .\n" },
        resolved: ["app"],
        untouched: [],
      },
      // A workspace's digest records every go.mod below the go.work, used or not, so the files it governs extract again.
      {
        name: "rename the tools module, which the workspace does not use",
        write: { "tools/go.mod": goMod("example.com/kit") },
        resolved: ["app"],
        untouched: [],
        extractedAgain: GO_SOURCES,
      },
      {
        name: "rename it back",
        write: { "tools/go.mod": goMod("example.com/tools") },
        resolved: ["app"],
        untouched: [],
        extractedAgain: GO_SOURCES,
      },
      { name: "delete the go.work", remove: ["go.work"], resolved: ["app", "tools"], untouched: [] },
    ],
  },
  {
    // A workspace that names a module outside its own directory. Editing that module's go.mod reaches the files the
    // workspace governs, and nothing else: not the go.mod of an unlisted sibling, nor the files of a module outside it.
    language: "Go workspace sibling",
    files: {
      "ws/go.work": "go 1.21\n\nuse (\n\t./app\n\t../shared\n)\n",
      "ws/app/go.mod": goMod("example.com/app"),
      "ws/app/main.go": 'package main\n\nimport "example.com/shared/calc"\n\nfunc main() { calc.Add() }\n',
      "ws/app/util.go": "package main\n\nfunc helper() {}\n",
      "shared/go.mod": goMod("example.com/shared"),
      "shared/calc/add.go": "package calc\n\nfunc Add() {}\n",
      "other/go.mod": goMod("example.com/other"),
      "other/main.go": 'package main\n\nimport "example.com/other/calc"\n\nfunc main() { calc.Add() }\n',
      "other/calc/add.go": "package calc\n\nfunc Add() {}\n",
      "outside/go.mod": goMod("example.com/outside"),
      "outside/main.go": 'package main\n\nimport "example.com/outside/calc"\n\nfunc main() { calc.Add() }\n',
      "outside/calc/add.go": "package calc\n\nfunc Add() {}\n",
    },
    uses: {
      shared: {
        site: { file: "ws/app/main.go", line: 5, token: "Add" },
        declaration: "shared/calc/add.go:3",
        declarationSite: { file: "shared/calc/add.go", line: 3, token: "Add" },
      },
      other: {
        site: { file: "other/main.go", line: 5, token: "Add" },
        declaration: "other/calc/add.go:3",
        declarationSite: { file: "other/calc/add.go", line: 3, token: "Add" },
      },
      outside: {
        site: { file: "outside/main.go", line: 5, token: "Add" },
        declaration: "outside/calc/add.go:3",
        declarationSite: { file: "outside/calc/add.go", line: 3, token: "Add" },
      },
    },
    seeded: ["shared", "other", "outside"],
    reopensDatabase: true,
    steps: [
      {
        name: "rename the sibling module the workspace names",
        write: { "shared/go.mod": goMod("example.com/renamed") },
        resolved: ["other", "outside"],
        untouched: ["other/main.go", "other/calc/add.go", "outside/main.go", "outside/calc/add.go"],
        extractedAgain: ["ws/app/main.go", "ws/app/util.go"],
      },
      {
        name: "rename it back",
        write: { "shared/go.mod": goMod("example.com/shared") },
        resolved: ["shared", "other", "outside"],
        untouched: ["other/main.go", "other/calc/add.go", "outside/main.go", "outside/calc/add.go"],
        extractedAgain: ["ws/app/main.go", "ws/app/util.go"],
      },
      {
        name: "rename the unlisted sibling module",
        write: { "other/go.mod": goMod("example.com/renamed") },
        resolved: ["shared", "outside"],
        untouched: ["ws/app/main.go", "ws/app/util.go", "shared/calc/add.go", "outside/main.go", "outside/calc/add.go"],
        extractedAgain: ["other/main.go"],
      },
      {
        name: "rename it back",
        write: { "other/go.mod": goMod("example.com/other") },
        resolved: ["shared", "other", "outside"],
        untouched: ["ws/app/main.go", "ws/app/util.go", "shared/calc/add.go", "outside/main.go", "outside/calc/add.go"],
        extractedAgain: ["other/main.go"],
      },
      {
        name: "delete the sibling's go.mod",
        remove: ["shared/go.mod"],
        resolved: ["other", "outside"],
        untouched: ["other/main.go", "other/calc/add.go", "outside/main.go", "outside/calc/add.go"],
        extractedAgain: ["ws/app/main.go", "ws/app/util.go"],
      },
      {
        name: "restore it",
        write: { "shared/go.mod": goMod("example.com/shared") },
        resolved: ["shared", "other", "outside"],
        untouched: ["other/main.go", "other/calc/add.go", "outside/main.go", "outside/calc/add.go"],
        extractedAgain: ["ws/app/main.go", "ws/app/util.go"],
      },
    ],
  },
];

/** `warm`, recording into `extracted` the project-relative source files it extracts again. */
function observed(warm: WarmBuild, root: string, extracted: Set<string>): WarmBuild {
  return {
    name: warm.name,
    build: async (buildRoot, report) => {
      const prepared = vi.spyOn(buildWorkers, "prepareFileContextForBuild");
      try {
        return await warm.build(buildRoot, report);
      } finally {
        for (const [file] of prepared.mock.calls) extracted.add(normalizePath(path.relative(root, String(file))));
        prepared.mockRestore();
      }
    },
  };
}

/** Compare coverage and every reference line with one query per index, then check for the use's line. */
async function referencesUseLine(checked: CheckedBuild, root: string, use: Use): Promise<boolean> {
  const request = await requestAt(root, use.declarationSite);
  const collect = async (index: ProjectIndex) => {
    const result = await findReferences(index, request);
    if (result.status !== "ok") return undefined;
    return {
      coverage: result.referenceCoverage.state,
      lines: result.references.map(
        (reference) => `${normalizePath(path.relative(root, reference.file))}:${reference.range.start.line}`,
      ),
    };
  };
  const warm = await collect(checked.index);
  const cold = await collect(checked.cold);
  expect(warm?.coverage, `reference coverage of ${use.declaration}`).toBe(cold?.coverage);
  expect(warm?.lines, `references of ${use.declaration}`).toEqual(cold?.lines);
  return warm?.lines.includes(`${use.site.file}:${use.site.line}`) ?? false;
}

/** Every use resolves as a cold build resolves it, to its declaration exactly when the step lists it. */
async function expectUses(warm: WarmBuild, root: string, fixture: Fixture, step: Step): Promise<Set<string>> {
  const extracted = new Set<string>();
  const checked = await warmMatchingCold(observed(warm, root, extracted), root);
  for (const [name, use] of Object.entries(fixture.uses)) {
    const resolved = step.resolved.includes(name);
    const definition = await definitionLocation(checked, root, use.site);
    expect(definition, `${step.name}: go-to-definition of ${name}`).toBe(resolved ? use.declaration : undefined);
    expect(await referencesUseLine(checked, root, use), `${step.name}: references of ${name}`).toBe(resolved);
  }
  return extracted;
}

describe("warm builds re-resolve the files below a manifest that changes, like a cold build", () => {
  for (const original of FIXTURES) {
    const rust = scopedJvm(original.language);
    const fixture = rust ? jvmFixture(original.language) : original;
    describe(fixture.language, () => {
      for (const { discovery, builds } of RUNS) {
        const checked = fixture.reopensDatabase ? [...builds, REOPENED_DISK_UPDATE] : builds;
        const name = `follows edited, added, and deleted manifests, ${discovery} ($name)`;
        const timeout = discovery === "git tracked" ? fixture.gitTrackedTimeout : undefined;
        it.each(checked)(
          name,
          async (warm) => {
            if (fixture.language.startsWith("Go")) useTypeScriptEngine("parsed files");
            const root = await createProject(fixture.files, discovery);
            await expectUses(warm, root, fixture, { name: "seed", resolved: fixture.seeded, untouched: [] });
            let previous = fixture.seeded;
            for (const step of fixture.steps) {
              await writeFiles(root, step.write ?? {});
              for (const file of step.remove ?? []) await fsp.rm(path.join(root, file));
              const extracted = await expectUses(warm, root, fixture, step);
              for (const [name, use] of Object.entries(fixture.uses)) {
                if (rust || previous.includes(name) === step.resolved.includes(name)) continue;
                expect(extracted.has(use.site.file), `${step.name}: ${use.site.file} is extracted again`).toBe(true);
              }
              for (const file of step.untouched) {
                expect(extracted.has(file), `${step.name}: ${file} is not extracted again`).toBe(false);
              }
              for (const file of step.extractedAgain ?? []) {
                expect(extracted.has(file), `${step.name}: ${file} is extracted again`).toBe(true);
              }
              previous = step.resolved;
            }
          },
          timeout,
        );
      }
    });
  }
});

function fixtureOf(language: string): Fixture {
  const fixture = FIXTURES.find((candidate) => candidate.language === language);
  if (!fixture) throw new Error(`No ${language} fixture`);
  return fixture;
}

/** A modification time in whole seconds, which a test restores exactly once it rewrites a file. */
const STAMP = 1_700_000_000;

describe("an update that names a manifest", () => {
  const MANIFEST = "lib/composer.json";

  /** A disk update with `options`, whose caller says the `named` files changed. */
  const diskUpdate = (options: BuildOptions, named: readonly string[] = []): WarmBuild => ({
    name: named.length ? "disk update that names the manifest" : "disk update",
    build: (root, report) =>
      buildProjectIndexIncremental(root, {
        ...SETTINGS,
        ...options,
        cache: "disk",
        report,
        ...(named.length ? { files: named.map((file) => path.join(root, file)) } : {}),
      }),
  });

  /** A project that a disk update with `options` built once, its `manifest` modified at `STAMP`. */
  async function seededProject(fixture: Fixture, manifest: string, discovery: Discovery, options: BuildOptions) {
    const root = await createProject(fixture.files, discovery);
    await fsp.utimes(path.join(root, manifest), STAMP, STAMP);
    await diskUpdate(options).build(root, { timings: {} });
    return root;
  }

  // A named manifest whose signature did not change moves nothing it governs, whatever that signature records.
  const PHP_MANIFEST = { language: "PHP", manifest: MANIFEST, governed: "lib/main.php" };
  const GO_MANIFEST = { language: "Go", manifest: "tools/go.mod", governed: "tools/t.go" };
  const UNCHANGED: ReadonlyArray<{
    language: string;
    manifest: string;
    governed: string;
    signature: string;
    discovery: Discovery;
    options: BuildOptions;
  }> = [
    { ...PHP_MANIFEST, signature: "a Git blob id", discovery: "git tracked", options: {} },
    { ...GO_MANIFEST, signature: "a Git blob id", discovery: "git tracked", options: {} },
    { ...PHP_MANIFEST, signature: "a content hash", discovery: "no git", options: {} },
    { ...GO_MANIFEST, signature: "a content hash", discovery: "no git", options: { cacheStrict: true } },
    { ...PHP_MANIFEST, signature: "only a stat", discovery: "no git", options: { cacheStrict: false } },
  ];
  it.each(UNCHANGED)(
    "extracts none of the files it governs when its signature did not change ($language, $signature)",
    async ({ language, manifest, governed, discovery, options }) => {
      const root = await seededProject(fixtureOf(language), manifest, discovery, options);
      const extracted = new Set<string>();
      await warmMatchingCold(observed(diskUpdate(options, [manifest]), root, extracted), root);
      expect(extracted.has(governed), `${governed} is not extracted again`).toBe(false);
    },
  );

  // Without Git and with `cacheStrict: false`, a manifest records only its size and modification time, as every file
  // does, so a remap that keeps both is not seen by the update that names it, as on main: the files it governs keep
  // their bindings, and with them go-to-definition and the detailed edges, while a lookup that resolves the import
  // again at query time reads the new mapping. The snapshot that update writes records the manifest's content hash,
  // which no row of a governed file was keyed with, so the next update extracts those files again, as a cold build
  // reads them. A new modification time, or a strict signature, which holds the content hash, shows the remap to the
  // update that names it.
  it.each([
    { edit: "keeps its stat", touched: STAMP, options: { cacheStrict: false }, seen: false },
    { edit: "changes its modification time", touched: STAMP + 60, options: { cacheStrict: false }, seen: true },
    { edit: "keeps its stat, strict", touched: STAMP, options: { cacheStrict: true }, seen: true },
  ] satisfies ReadonlyArray<{ edit: string; touched: number; options: BuildOptions; seen: boolean }>)(
    "follows a remap of the manifest once its signature shows it ($edit)",
    async ({ edit, touched, options, seen }) => {
      const files = {
        [MANIFEST]: composer("Lib", "old/"),
        "lib/view.php": "<?php\nuse Lib\\Gadget;\nfunction make() { return new Gadget(); }\n",
        "lib/old/Gadget.php": gadget("Lib", 1),
        "lib/new/Gadget.php": gadget("Lib", 2),
        "public/index.php": "<?php\nnamespace App;\nfunction index() { return 1; }\n",
      };
      const root = await createProject(files, "no git");
      // Every file was last modified well before the builds, as in a checkout.
      for (const file of Object.keys(files)) await fsp.utimes(path.join(root, file), STAMP, STAMP);
      const probe: ProbeSites = {
        uses: [{ file: "lib/view.php", line: 3, token: "Gadget" }],
        declarations: ["lib/old/Gadget.php", "lib/new/Gadget.php"].map(gadgetClass),
        rename: true,
        newName: "Widget",
        detail: true,
      };
      const seeded = await diskUpdate(options).build(root, { timings: {} });
      const before = await consumerAnswers(root, await snapshotOf(root, seeded), probe);
      const manifest = path.join(root, MANIFEST);
      await fsp.writeFile(manifest, composer("Lib", "new/"));
      await fsp.utimes(manifest, touched, touched);
      const extracted = new Set<string>();
      const named = await observed(diskUpdate(options, [MANIFEST]), root, extracted).build(root, { timings: {} });
      const answers = await consumerAnswers(root, await snapshotOf(root, named), probe);
      const cold = await consumerAnswers(root, await coldSnapshot(root), probe);
      expect(cold.gotos.map(gotoLine)).toEqual(["lib/new/Gadget.php:3"]);
      const bindings = { gotos: before.gotos, instantiates: before.instantiates };
      const expected = seen ? cold : expect.objectContaining(bindings);
      expect(answers, edit).toEqual(expected);
      expect(answers.gotos.map(gotoLine), edit).toEqual([`lib/${seen ? "new" : "old"}/Gadget.php:3`]);
      expect(extracted.has("lib/view.php"), `${edit}: lib/view.php is extracted again`).toBe(seen);
      expect(extracted.has("public/index.php"), `${edit}: public/index.php is not extracted again`).toBe(false);
      clearMemoryCache();
      const later = await diskUpdate(options).build(root, { timings: {} });
      expect(await consumerAnswers(root, await snapshotOf(root, later), probe), `${edit}, in a later process`).toEqual(
        cold,
      );
    },
  );

  it.each(["memory", "disk", "reopened disk"] as const)(
    "recovers a same-stat nested go.mod remap on the next build (%s)",
    async (mode) => {
      const files = {
        "mod/go.mod": goMod("example.com/aaa"),
        "mod/main.go": 'package main\n\nimport "example.com/aaa/util"\n\nfunc main() { util.Run() }\n',
        "mod/util/run.go": "package util\n\nfunc Run() {}\n",
        "decoy/run.go": "package decoy\n\nfunc Run() {}\n",
      };
      const root = await createProject(files, "no git");
      for (const file of Object.keys(files)) await fsp.utimes(path.join(root, file), STAMP, STAMP);
      const probe: ProbeSites = {
        uses: [{ file: "mod/main.go", line: 5, token: "Run" }],
        declarations: ["mod/util/run.go", "decoy/run.go"].map((file) => ({ file, line: 3, token: "Run" })),
        rename: true,
        detail: true,
      };
      const options = { ...SETTINGS, cache: mode === "memory" ? "memory" : "disk", cacheStrict: false } as const;
      const seed = await buildProjectIndexIncremental(root, options);
      const before = await consumerAnswers(root, await snapshotOf(root, seed), probe);
      expect(before.gotos.map(gotoLine)).toEqual(["mod/util/run.go:3"]);

      const manifest = path.join(root, "mod/go.mod");
      await fsp.writeFile(manifest, goMod("example.com/bbb"));
      await fsp.utimes(manifest, STAMP, STAMP);
      await buildProjectIndexIncremental(root, { ...options, files: [manifest] });
      if (mode === "reopened disk") {
        clearMemoryCache();
        closeDiskCacheDatabase(root, options);
      }

      const warm = await buildProjectIndexIncremental(root, options);
      const cold = await consumerAnswers(root, await coldSnapshot(root), probe);
      expect(cold.gotos).not.toEqual(before.gotos);
      expect(await consumerAnswers(root, await snapshotOf(root, warm), probe)).toEqual(cold);
    },
  );

  // Naming a build file whose signature did not change moves nothing, so the detailed graph that a session saved
  // beside the index stays valid: a later session reads it rather than building it again.
  it.each([
    { language: "Java", manifest: "app/pom.xml" },
    { language: "Kotlin", manifest: "app/build.gradle.kts" },
  ])(
    "keeps the detailed graph a session saved when it names an unchanged $manifest",
    async ({ language, manifest }) => {
      const { files, probe } = consumerCase(language);
      const root = await createProject(files, "no git");
      const buildOptions: BuildOptions = { ...SETTINGS, cache: "disk", cacheStrict: false };
      await createAgentSession({ root, buildOptions }).loadProject();
      const saved = await fsp.readFile(detailedSidecarPath(root));
      await buildProjectIndexIncremental(root, { ...buildOptions, files: [path.join(root, manifest)] });
      expect(await fsp.readFile(detailedSidecarPath(root))).toEqual(saved);
      clearMemoryCache();
      const builds = spyOnDetailedGraphBuilds();
      const later = await createAgentSession({ root, buildOptions }).loadProject();
      expect(builds, "a later session builds no detailed graph").not.toHaveBeenCalled();
      expect(await consumerAnswers(root, later, probe)).toEqual(
        await consumerAnswers(root, await coldSnapshot(root), probe),
      );
    },
  );
});

describe("an update that changes no manifest", () => {
  const EDIT = { "util/a.go": "package util\n\nfunc Run() {}\n\nfunc B() {}\n" };

  it("checks only the names of the changed and deleted files", async () => {
    const root = await createProject(fixtureOf("Go").files, "git tracked");
    await DISK_UPDATE.build(root, { timings: {} });
    await writeFiles(root, EDIT);
    await fsp.rm(path.join(root, "tools/inner/i.go"));
    const checks = vi.spyOn(scopeManifestModule, "isScopeManifest");
    await DISK_UPDATE.build(root, { timings: {} });
    const checked = checks.mock.calls.map(([file]) => normalizePath(path.relative(root, file)));
    expect(checked.sort()).toEqual(["tools/inner/i.go", "util/a.go"]);
  });
});

/** What consumers answer about a case's sites, with every detailed `instantiates` edge, as `from -> to @site`. */
type ConsumerAnswers = ProbedAnswers & { instantiates: string[] };

/** A change to a project, with what consumers answer after it. */
type ConsumerStep = {
  name: string;
  write?: Record<string, string>;
  remove?: readonly string[];
  move?: readonly [from: string, to: string];
  /** Where go-to-definition lands from each use, as `file:line`, or the status it reports. */
  gotos: readonly string[];
  /** Answers pinned exactly; every answer also equals a cold build's. */
  expected?: Partial<ConsumerAnswers>;
};

/** A project, the uses and declarations every consumer is asked about, and changes to the manifests that govern them. */
type ConsumerCase = {
  language: string;
  discovery: Discovery;
  options?: BuildOptions;
  files: Record<string, string>;
  probe: ProbeSites;
  steps: readonly ConsumerStep[];
  /** Also checks a disk update that opens the cache database again, as a new process does, before every build. */
  reopensDatabase?: true;
  /** The test deadline in milliseconds, for a case with many steps; the default of the suite otherwise. */
  timeout?: number;
};

const gadget = (namespace: string, value: number): string =>
  `<?php\nnamespace ${namespace};\nclass Gadget { public static function ping(): int { return ${value}; } }\n`;
const gadgetUse = (namespace: string): string =>
  `<?php\nnamespace ${namespace};\nuse Lib\\Gadget as LocalGadget;\nfunction view() { return LocalGadget::ping(); }\nfunction create() { return new LocalGadget(); }\n`;
const goWorkspace = (module: string): string => `go 1.21\n\nuse (\n\t./app\n\t./${module}\n)\n`;
const goAdd = (value: number): string => `package calc\n\nfunc Add(a, b int) int { return ${value} }\n`;
const kotlinHelper = (pkg: string, value: number): string =>
  `package ${pkg}\nclass Helper { fun ping(): Int = ${value} }\n`;
const gadgetClass = (file: string): Site => ({ file, line: 3, token: "Gadget" });
const newGadget = (file: string): Site => ({ file, line: 5, token: "LocalGadget" });

function jvmFixture(language: string): Fixture {
  const java = language === "Java";
  const manifest = java ? "app/pom.xml" : "app/build.gradle.kts";
  const alt = java ? "app/build.gradle" : "app/settings.gradle.kts";
  const user = java ? JAVA_STATIC_USE : "app/Main.kt";
  const target = java ? "app/src/main/java/lib/Helper.java" : "app/Helper.kt";
  const other = java ? JAVA_LIB_HELPER : "lib/Helper.kt";
  const helper = (value: number) =>
    java ? javaHelper("lib", value) : `package lib\nobject Helper { fun ping(): Int = ${value} }\n`;
  return {
    language,
    files: {
      [manifest]: "",
      [target]: helper(1),
      [other]: helper(2),
      [user]: java
        ? "package app;\nimport lib.Helper;\npublic class Use { int run() { return Helper.ping(); } }\n"
        : "package app\nimport lib.Helper\nfun main(): Int = Helper.ping()\n",
    },
    uses: {
      ping: { site: ping(user, 3), declaration: `${target}:2`, declarationSite: ping(target, 2) },
    },
    seeded: ["ping"],
    steps: [
      { name: "remove the build boundary", remove: [manifest], resolved: [], untouched: [target, other, user] },
      { name: "add another build file", write: { [alt]: "" }, resolved: ["ping"], untouched: [target, other, user] },
      {
        name: "edit only its contents",
        write: { [alt]: "// ignored\n" },
        resolved: ["ping"],
        untouched: [target, other, user],
      },
      {
        name: "restore the original kind",
        remove: [alt],
        write: { [manifest]: "" },
        resolved: ["ping"],
        untouched: [target, other, user],
      },
    ],
  };
}

function jvmConsumer(language: string): ConsumerCase {
  const fixture = jvmFixture(language);
  const { site, declarationSite } = fixture.uses.ping!;
  const other = language === "Java" ? JAVA_LIB_HELPER : "lib/Helper.kt";
  const locate = ({ file, line, token }: Site) =>
    `${file}:${line}:${columnOf(fixture.files[file]!.split("\n"), line, token)}`;
  return {
    language,
    discovery: "git tracked",
    files: fixture.files,
    probe: {
      uses: [site],
      declarations: [declarationSite, ping(other, 2)],
      rename: true,
      newName: "pong",
      detail: true,
    },
    reopensDatabase: true,
    steps: [{ name: "seed", resolved: fixture.seeded }, ...fixture.steps].map(({ name, resolved, ...change }) => {
      const known = !!resolved.length;
      const sites = known ? [locate(site), locate(declarationSite)].sort() : [locate(declarationSite)];
      const lists = [sites, [locate(ping(other, 2))]];
      return {
        name,
        ...change,
        gotos: known ? [fixture.uses.ping!.declaration] : ["not_found"],
        expected: {
          references: lists.map((sites) => ({ coverage: known ? "complete" : "partial", sites })),
          renames: lists.map((sites) => ({ safe: known, sites })),
        },
      };
    }),
  };
}
const JAVA_OTHER_HELPER = "other/src/main/java/other/Helper.java";
const GRADLE_SCRIPT = 'plugins { kotlin("jvm") }\n';

/**
 * What consumers answer about a method declared at `target` and at `decoy`, two `file:line:column` sites, when `call`
 * reaches the target. Until a call proves its target, both declarations keep partial coverage and an unsafe rename.
 */
function methodAnswers(
  target: string,
  decoy: string,
  call?: { site: string; edges: readonly string[] },
): Partial<ConsumerAnswers> {
  if (!call) {
    const unproven = (site: string) => ({ safe: false, sites: [site], warnings: [`unresolved_reference:${site}`] });
    return {
      references: [
        { coverage: "partial", sites: [target] },
        { coverage: "partial", sites: [decoy] },
      ],
      calls: [],
      renames: [unproven(target), unproven(decoy)],
    };
  }
  const targetSites = [call.site, target].sort();
  return {
    references: [
      { coverage: "complete", sites: targetSites },
      { coverage: "complete", sites: [decoy] },
    ],
    calls: [...call.edges],
    renames: [
      { safe: true, sites: targetSites, warnings: [] },
      { safe: true, sites: [decoy], warnings: [] },
    ],
  };
}
const JAVA_UNREACHED = methodAnswers(`${JAVA_LIB_HELPER}:2:41`, `${JAVA_OTHER_HELPER}:2:41`);
const JAVA_REACHED = methodAnswers(`${JAVA_LIB_HELPER}:2:41`, `${JAVA_OTHER_HELPER}:2:41`, {
  site: `${JAVA_STATIC_USE}:3:46`,
  edges: [`${JAVA_STATIC_USE}:run -> ${JAVA_LIB_HELPER}:ping @${JAVA_STATIC_USE}:3:46`],
});
const KOTLIN_UNREACHED = methodAnswers("lib/Helper.kt:2:20", "other/Helper.kt:2:20");
const KOTLIN_REACHED = methodAnswers("lib/Helper.kt:2:20", "other/Helper.kt:2:20", {
  site: "app/Main.kt:5:17",
  edges: [
    "app/Main.kt:main -> lib/Helper.kt:Helper @app/Main.kt:4:24",
    "app/Main.kt:main -> lib/Helper.kt:ping @app/Main.kt:5:17",
  ],
});

/**
 * What consumers answer about the two classes the mapped importer can bind and the decoy's class, once the importer
 * binds `bound` (none while it is hidden). Its import, alias, call, and constructor reference the bound class, its
 * constructor instantiates it, and renaming the class edits only the import: the alias keeps its name.
 */
function constructorAnswers(bound: string | null): Partial<ConsumerAnswers> {
  // The `use` import, its alias, the static call through the alias, and the constructor, in each importer.
  const sitesIn = (importer: string): string[] => ["3:19", "3:9", "4:26", "5:32"].map((at) => `${importer}:${at}`);
  const classes = ["ws/old/Gadget.php", "ws/new/Gadget.php"].map((file) => ({
    declaration: `${file}:3:7`,
    sites: file === bound ? sitesIn("ws/view.inc") : [],
    importToken: file === bound ? ["ws/view.inc:3:9"] : [],
  }));
  classes.push({
    declaration: "ws/isolated/own/Gadget.php:3:7",
    sites: sitesIn("ws/isolated/view.php"),
    importToken: ["ws/isolated/view.php:3:9"],
  });
  const importerEdge = bound === null ? [] : [`ws/view.inc:create -> ${bound}:Gadget @ws/view.inc:5:32`];
  return {
    references: classes.map(({ declaration, sites }) => ({ coverage: "complete", sites: [declaration, ...sites] })),
    renames: classes.map(({ declaration, importToken }) => ({
      safe: true,
      sites: [declaration, ...importToken],
      warnings: [],
    })),
    instantiates: [
      "public/view.php:create -> root/Gadget.php:Gadget @public/view.php:5:32",
      "ws/isolated/view.php:create -> ws/isolated/own/Gadget.php:Gadget @ws/isolated/view.php:5:32",
      ...importerEdge,
    ],
  };
}

// Two existing targets of one prefix, an importer with a mapped extension that an ignore file hides, and a decoy that
// its own composer.json maps with the same prefix.
const COMPOSER_FILES = {
  "composer.json": composer("Lib", "root/"),
  "root/Gadget.php": gadget("Lib", 10),
  "root-alt/Gadget.php": gadget("Lib", 11),
  "public/view.php": gadgetUse("Main"),
  "ws/composer.json": composer("Lib", "old/"),
  "ws/old/Gadget.php": gadget("Lib", 1),
  "ws/new/Gadget.php": gadget("Lib", 2),
  "ws/view.inc": gadgetUse("Client"),
  "ws/isolated/composer.json": composer("Lib", "own/"),
  "ws/isolated/own/Gadget.php": gadget("Lib", 3),
  "ws/isolated/view.php": gadgetUse("Other"),
};
const COMPOSER_OPTIONS: BuildOptions = { languageExtensions: { ".inc": "php" } };
const SEED = { name: "seed" };
const REMAP = {
  name: "point the nested prefix at its other target",
  write: { "ws/composer.json": composer("Lib", "new/") },
};
const HIDE = { name: "hide the mapped importer", write: { ".gitignore": "ws/view.inc\n" } };
const SHOW = { name: "show it", remove: [".gitignore"] };
const DROP_ROOT = { name: "delete the root composer.json", remove: ["composer.json"] };
const RESTORE_ROOT = { name: "restore it", write: { "composer.json": composer("Lib", "root/") } };
const ROOT_VIEWS = ["public/view.php", "isolated/view.php"];
const ROOT_TARGETS = ["old/Gadget.php", "new/Gadget.php", "isolated/own/Gadget.php"];
const ROOT_COMPOSER_FILES = {
  "composer.json": composer("Lib", "old/"),
  "public/view.php": gadgetUse("Client"),
  "old/Gadget.php": gadget("Lib", 1),
  "new/Gadget.php": gadget("Lib", 2),
  "isolated/composer.json": composer("Lib", "own/"),
  "isolated/view.php": gadgetUse("Isolated"),
  "isolated/own/Gadget.php": gadget("Lib", 3),
};
/** Where the static call and the constructor of each view land once the root prefix maps to `bound`. */
const rootGotos = (bound: string): string[] => [
  `${bound}/Gadget.php:3`,
  `${bound}/Gadget.php:3`,
  "isolated/own/Gadget.php:3",
  "isolated/own/Gadget.php:3",
];

/**
 * What consumers answer about the method and class of both root targets and of the isolated decoy once the root prefix
 * maps to `bound`. The public view's call, import, alias, and constructor reach the bound class, renaming that class
 * edits only the import, and the isolated view keeps its own class.
 */
function rootComposerAnswers(bound: string): Partial<ConsumerAnswers> {
  const viewOf = (target: string): string | undefined => {
    if (target === "isolated/own/Gadget.php") return "isolated/view.php";
    return target === `${bound}/Gadget.php` ? "public/view.php" : undefined;
  };
  const methodSites = (target: string, view: string | undefined) => [
    `${target}:3:39`,
    ...(view ? [`${view}:4:39`] : []),
  ];
  const classSites = (target: string, view: string | undefined) => [
    `${target}:3:7`,
    ...(view ? ["3:19", "3:9", "4:26", "5:32"].map((at) => `${view}:${at}`) : []),
  ];
  return {
    references: ROOT_TARGETS.flatMap((target) => [
      { coverage: "complete", sites: methodSites(target, viewOf(target)) },
      { coverage: "complete", sites: classSites(target, viewOf(target)) },
    ]),
    calls: [
      "isolated/view.php:view -> isolated/own/Gadget.php:ping @isolated/view.php:4:39",
      `public/view.php:view -> ${bound}/Gadget.php:ping @public/view.php:4:39`,
    ],
    renames: ROOT_TARGETS.flatMap((target) => {
      const view = viewOf(target);
      return [
        { safe: true, sites: methodSites(target, view), warnings: [] },
        { safe: true, sites: [`${target}:3:7`, ...(view ? [`${view}:3:9`] : [])], warnings: [] },
      ];
    }),
    instantiates: [
      "isolated/view.php:create -> isolated/own/Gadget.php:Gadget @isolated/view.php:5:32",
      `public/view.php:create -> ${bound}/Gadget.php:Gadget @public/view.php:5:32`,
    ],
  };
}

const replacedLibrary = (target: string): string =>
  `${goMod("example.com/workspace")}\nrequire example.com/lib v0.0.0\nreplace example.com/lib => ../${target}\n`;

const SIBLING_GO_MANIFEST = "shared/go.mod";
const SECOND_SIBLING_GO_MANIFEST = "other/go.mod";
const SIBLING_GO_TARGETS = ["shared/calc/add.go", "ws/app/calc/add.go", "other/calc/add.go"] as const;
/** A go.work whose only `use` directory is `directory`, a sibling of the workspace directory. */
const siblingGoWork = (directory: string): string => `go 1.21\n\nuse "${directory}" // sibling of the workspace\n`;
const SIBLING_GO_CASES = (["git tracked", "no git"] as const).map<ConsumerCase>((discovery) => {
  const [sibling, fallback, other] = SIBLING_GO_TARGETS;
  const member = goMod("example.com/lib");
  const saved = `${SIBLING_GO_MANIFEST}.old`;
  const step = (
    name: string,
    selected: string | null,
    change: Pick<ConsumerStep, "write" | "remove" | "move"> = {},
  ) => ({
    name,
    ...change,
    gotos: [selected === null ? "not_found" : `${selected}:3`],
    expected: goCallAnswers(selected, SIBLING_GO_TARGETS),
  });
  return {
    language: `Go sibling workspace member, ${discovery}`,
    discovery,
    reopensDatabase: true,
    timeout: 120_000,
    files: {
      "ws/go.work": siblingGoWork("../shared"),
      "ws/app/go.mod": member,
      "ws/app/main.go":
        'package main\n\nimport calc "example.com/lib/calc"\n\nfunc Run() int { return calc.Add(1, 2) }\n',
      [SIBLING_GO_MANIFEST]: member,
      [sibling]: goAdd(1),
      [fallback]: goAdd(2),
      [other]: goAdd(3),
    },
    probe: {
      uses: [{ file: "ws/app/main.go", line: 5, token: "Add" }],
      declarations: SIBLING_GO_TARGETS.map((file) => ({ file, line: 3, token: "Add" })),
      rename: true,
      newName: "Plus",
      detail: true,
    },
    steps: [
      step("seed", sibling),
      step("rename the sibling module", null, { write: { [SIBLING_GO_MANIFEST]: goMod("example.com/workspace") } }),
      step("edit the sibling module's replacement", other, {
        write: { [SIBLING_GO_MANIFEST]: replacedLibrary("other") },
      }),
      step("restore the original module path", sibling, { write: { [SIBLING_GO_MANIFEST]: member } }),
      step("delete the last workspace member's manifest", fallback, { remove: [SIBLING_GO_MANIFEST] }),
      step("restore the workspace member's manifest", sibling, { write: { [SIBLING_GO_MANIFEST]: member } }),
      step("rename the workspace member's manifest away", fallback, { move: [SIBLING_GO_MANIFEST, saved] }),
      step("rename the workspace member's manifest back", sibling, { move: [saved, SIBLING_GO_MANIFEST] }),
      // The workspace names another sibling, whose manifest the build did not sign until the switch. Every step is
      // answered by a build that carries the earlier steps' state: a parse of the old go.work must not outlive its build.
      step("list a second sibling module that no go.work names", sibling, {
        write: { [SECOND_SIBLING_GO_MANIFEST]: member },
      }),
      step("switch the workspace to the second sibling", other, { write: { "ws/go.work": siblingGoWork("../other") } }),
      step("rename the second sibling's module", null, {
        write: { [SECOND_SIBLING_GO_MANIFEST]: goMod("example.com/workspace") },
      }),
      step("restore the second sibling's module", other, { write: { [SECOND_SIBLING_GO_MANIFEST]: member } }),
      step("edit the first sibling, which the workspace no longer names", other, {
        write: { [SIBLING_GO_MANIFEST]: goMod("example.com/workspace") },
      }),
      step("switch the workspace back to the first sibling", null, {
        write: { "ws/go.work": siblingGoWork("../shared") },
      }),
      step("restore the first sibling's module", sibling, { write: { [SIBLING_GO_MANIFEST]: member } }),
    ],
  };
});

const NESTED_OLD = "deploy/old/Gadget.php";
const NESTED_NEW = "deploy/new/Gadget.php";
const NESTED_OWN = "nested/isolated/own/Gadget.php";
const NESTED_TARGETS = [NESTED_OLD, NESTED_NEW, NESTED_OWN];
const NESTED_VIEWS = ["nested/one.inc", "nested/two.inc", "nested/isolated/view.php"];
// A nested composer.json maps the prefix of two importers, one with a mapped extension, to the old target; a decoy
// importer below it has a composer.json of its own that maps the same prefix to its own class.
const NESTED_FILES = {
  "nested/composer.json": composer("Lib", "../deploy/old/"),
  "nested/one.inc": gadgetUse("One"),
  "nested/two.inc": gadgetUse("Two"),
  "nested/isolated/composer.json": composer("Lib", "own/"),
  "nested/isolated/view.php": gadgetUse("Isolated"),
  [NESTED_OLD]: gadget("Lib", 1),
  [NESTED_NEW]: gadget("Lib", 2),
  [NESTED_OWN]: gadget("Lib", 3),
};

/** The importers the nested composer.json governs bind `target`; the isolated view keeps its own class. */
const nestedBinding = (target: string): Record<string, string> => ({
  "nested/one.inc": target,
  "nested/two.inc": target,
  "nested/isolated/view.php": NESTED_OWN,
});

/** Each view's static call and constructor, and the method and class of each target of `Lib\Gadget`, with a rename. */
function gadgetProbe(views: readonly string[], targets: readonly string[]): ProbeSites {
  return {
    uses: views.flatMap((file) => [ping(file, 4), newGadget(file)]),
    declarations: targets.flatMap((file) => [ping(file, 3), gadgetClass(file)]),
    rename: true,
    newName: "Renamed",
    detail: true,
  };
}
const NESTED_PROBE = gadgetProbe(NESTED_VIEWS, NESTED_TARGETS);

/** Where go-to-definition lands from the static call and the constructor of each view, as `file:line`. */
function gadgetGotos(views: readonly string[], binding: Readonly<Record<string, string>>): string[] {
  return views.flatMap((view) => {
    const target = binding[view];
    return target ? [`${target}:3`, `${target}:3`] : ["not_found", "not_found"];
  });
}

/**
 * What consumers answer about `gadgetProbe(views, targets)` once each view in `binding` binds its target and the
 * others, hidden by an ignore file, are not in the project. A bound view's import, alias, call, and constructor
 * reference its class, its call references the method, its constructor instantiates the class, and renaming the class
 * edits only the import: the alias keeps its name.
 */
function gadgetAnswers(
  targets: readonly string[],
  views: readonly string[],
  binding: Readonly<Record<string, string>>,
): Partial<ConsumerAnswers> {
  const bound = views.filter((view) => binding[view]);
  const viewsOf = (target: string): string[] => bound.filter((view) => binding[view] === target);
  const methodSites = (target: string): string[] =>
    [`${target}:3:39`, ...viewsOf(target).map((view) => `${view}:4:39`)].sort();
  const classSites = (target: string): string[] =>
    [
      `${target}:3:7`,
      ...viewsOf(target).flatMap((view) => ["3:19", "3:9", "4:26", "5:32"].map((at) => `${view}:${at}`)),
    ].sort();
  const importSites = (target: string): string[] =>
    [`${target}:3:7`, ...viewsOf(target).map((view) => `${view}:3:9`)].sort();
  return {
    references: targets.flatMap((target) => [
      { coverage: "complete", sites: methodSites(target) },
      { coverage: "complete", sites: classSites(target) },
    ]),
    calls: bound.map((view) => `${view}:view -> ${binding[view]}:ping @${view}:4:39`).sort(),
    renames: targets.flatMap((target) => [
      { safe: true, sites: methodSites(target), warnings: [] },
      { safe: true, sites: importSites(target), warnings: [] },
    ]),
    instantiates: bound.map((view) => `${view}:create -> ${binding[view]}:Gadget @${view}:5:32`).sort(),
  };
}

/** A change to the project and what consumers answer after it, once each view in `binding` binds its target. */
function gadgetStep(
  name: string,
  change: { write?: Record<string, string>; remove?: readonly string[] },
  binding: Readonly<Record<string, string>>,
  withPublic = false,
): ConsumerStep {
  const views = withPublic ? ["public/view.php", ...NESTED_VIEWS] : NESTED_VIEWS;
  return {
    name,
    ...change,
    gotos: gadgetGotos(views, binding),
    expected: gadgetAnswers(NESTED_TARGETS, views, binding),
  };
}

// A package's composer.json maps only its own namespace, so its importer reaches `Shared\Thing` and `Legacy\Old` through
// the manifests above it, nearest first: one between the package and the root, then the root's. Both map `Shared\` by
// PSR-4 and one classmap directory to a copy of each class of their own.
const ANCESTOR_IMPORTER = "src/Lib/Cache/Order.php";
const ANCESTOR_MIDDLE = "src/Lib/composer.json";
const ANCESTOR_CLASSES = [
  { name: "Thing", copies: { middle: "src/Lib/Shared/Thing.php", root: "shared/Thing.php" }, use: 3, construct: 5 },
  { name: "Old", copies: { middle: "src/Lib/classmap/Old.php", root: "legacy/Old.php" }, use: 4, construct: 6 },
] as const;
const ANCESTOR_SOURCE = [
  "<?php",
  "namespace Lib\\Cache;",
  "use Shared\\Thing;",
  "use Legacy\\Old;",
  "function thing() { return new Thing(); }",
  "function old() { return new Old(); }",
  "",
].join("\n");
const autoloadManifest = (autoload: Readonly<Record<string, unknown>>): string =>
  `${JSON.stringify({ autoload }, null, 1)}\n`;
const ANCESTOR_MIDDLE_MANIFEST = autoloadManifest({ "psr-4": { "Shared\\": "Shared/" }, classmap: ["classmap/"] });
const ANCESTOR_ROOT_MANIFEST = autoloadManifest({ "psr-4": { "Shared\\": "shared/" }, classmap: ["legacy/"] });
// The same prefix and classmap directory, pointed at directories that hold no class.
const ANCESTOR_MIDDLE_ELSEWHERE = autoloadManifest({ "psr-4": { "Shared\\": "Missing/" }, classmap: ["missing/"] });
const ANCESTOR_ROOT_ELSEWHERE = autoloadManifest({ "psr-4": { "Shared\\": "missing/" }, classmap: ["missing/"] });
const ancestorClass = (namespace: string, name: string): string => `<?php\nnamespace ${namespace};\nclass ${name} {}\n`;
const ANCESTOR_FILES: Record<string, string> = {
  "composer.json": ANCESTOR_ROOT_MANIFEST,
  [ANCESTOR_MIDDLE]: ANCESTOR_MIDDLE_MANIFEST,
  "src/Lib/Cache/composer.json": composer("Lib\\Cache", ""),
  [ANCESTOR_IMPORTER]: ANCESTOR_SOURCE,
  [ANCESTOR_CLASSES[0].copies.middle]: ancestorClass("Shared", "Thing"),
  [ANCESTOR_CLASSES[0].copies.root]: ancestorClass("Shared", "Thing"),
  [ANCESTOR_CLASSES[1].copies.middle]: ancestorClass("Legacy", "Old"),
  [ANCESTOR_CLASSES[1].copies.root]: ancestorClass("Legacy", "Old"),
};
const ANCESTOR_PROBE: ProbeSites = {
  uses: ANCESTOR_CLASSES.map((cls) => ({ file: ANCESTOR_IMPORTER, line: cls.construct, token: cls.name })),
  declarations: ANCESTOR_CLASSES.flatMap((cls) =>
    [cls.copies.middle, cls.copies.root].map((file) => ({ file, line: 3, token: cls.name })),
  ),
  rename: true,
  newName: "Renamed",
  detail: true,
};

/** The copy of each class, `Thing` and `Old`, that the importer's `use` binds; none when no manifest reaches it. */
type AncestorBinding = readonly ["middle" | "root" | null, "middle" | "root" | null];

/**
 * What consumers answer about the copies of both classes once the importer binds `bound`. A bound copy has the import
 * and the constructor as references, and a rename edits both; the other copy keeps only its declaration. The importer's
 * function has the `uses` edge, which has no site, and the `instantiates` edge to the bound copy alone. When no manifest
 * reaches a class, the construction may name either copy: both keep it as a candidate under partial references and an
 * unsafe rename, and no edge is recorded.
 */
function ancestorAnswers(bound: AncestorBinding): Partial<ConsumerAnswers> {
  const lines = ANCESTOR_SOURCE.split("\n");
  const importerSite = (line: number, token: string): string =>
    `${ANCESTOR_IMPORTER}:${line}:${columnOf(lines, line, token)}`;
  const references: ConsumerAnswers["references"] = [];
  const renames: ConsumerAnswers["renames"] = [];
  const uses: string[] = [];
  const instantiates: string[] = [];
  ANCESTOR_CLASSES.forEach((cls, index) => {
    const binding = bound[index];
    const imported = importerSite(cls.use, cls.name);
    const constructed = importerSite(cls.construct, cls.name);
    for (const copy of ["middle", "root"] as const) {
      const declaration = `${cls.copies[copy]}:3:7`;
      if (!binding) {
        const sites = [declaration, constructed].sort();
        references.push({ coverage: "partial", sites });
        renames.push({ safe: false, sites, warnings: [`unresolved_reference:${declaration}`] });
        continue;
      }
      const sites = copy === binding ? [declaration, imported, constructed].sort() : [declaration];
      references.push({ coverage: "complete", sites });
      renames.push({ safe: true, sites, warnings: [] });
    }
    if (!binding) return;
    const edge = `${ANCESTOR_IMPORTER}:${cls.name.toLowerCase()} -> ${cls.copies[binding]}:${cls.name}`;
    uses.push(`${edge} @`);
    instantiates.push(`${edge} @${constructed}`);
  });
  return { references, renames, calls: [], uses: uses.sort(), instantiates: instantiates.sort() };
}
const ancestorGotos = (bound: AncestorBinding): string[] =>
  ANCESTOR_CLASSES.map((cls, index) => {
    const copy = bound[index];
    return copy ? `${cls.copies[copy]}:3` : "not_found";
  });
/** A step that leaves the importer bound to `bound`, with the answers that binding gives. */
function ancestorStep(
  name: string,
  change: { write?: Record<string, string>; remove?: readonly string[] },
  bound: AncestorBinding,
): ConsumerStep {
  return { name, ...change, gotos: ancestorGotos(bound), expected: ancestorAnswers(bound) };
}

const CONSUMER_CASES: readonly ConsumerCase[] = [
  {
    language: "PHP",
    discovery: "git untracked",
    options: COMPOSER_OPTIONS,
    files: COMPOSER_FILES,
    probe: {
      uses: [ping("ws/view.inc", 4), ping("public/view.php", 4), ping("ws/isolated/view.php", 4)],
      declarations: [
        "ws/old/Gadget.php",
        "ws/new/Gadget.php",
        "ws/isolated/own/Gadget.php",
        "root/Gadget.php",
        "root-alt/Gadget.php",
      ].map((file) => ping(file, 3)),
      rename: true,
      newName: "pong",
      detail: true,
    },
    steps: [
      { ...SEED, gotos: ["ws/old/Gadget.php:3", "root/Gadget.php:3", "ws/isolated/own/Gadget.php:3"] },
      { ...REMAP, gotos: ["ws/new/Gadget.php:3", "root/Gadget.php:3", "ws/isolated/own/Gadget.php:3"] },
      { ...HIDE, gotos: ["not_found", "root/Gadget.php:3", "ws/isolated/own/Gadget.php:3"] },
      { ...SHOW, gotos: ["ws/new/Gadget.php:3", "root/Gadget.php:3", "ws/isolated/own/Gadget.php:3"] },
      // Without a mapping, the use binds by its declared namespace to the first of the two root-level classes.
      { ...DROP_ROOT, gotos: ["ws/new/Gadget.php:3", "root-alt/Gadget.php:3", "ws/isolated/own/Gadget.php:3"] },
      { ...RESTORE_ROOT, gotos: ["ws/new/Gadget.php:3", "root/Gadget.php:3", "ws/isolated/own/Gadget.php:3"] },
    ],
  },
  {
    // The class that the mapped importer constructs through its alias, the old target, and the decoy's class.
    language: "PHP constructor",
    discovery: "git untracked",
    options: COMPOSER_OPTIONS,
    files: COMPOSER_FILES,
    probe: {
      uses: [newGadget("ws/view.inc"), newGadget("ws/isolated/view.php")],
      declarations: ["ws/old/Gadget.php", "ws/new/Gadget.php", "ws/isolated/own/Gadget.php"].map(gadgetClass),
      rename: true,
      newName: "Widget",
      detail: true,
    },
    steps: [
      {
        ...SEED,
        gotos: ["ws/old/Gadget.php:3", "ws/isolated/own/Gadget.php:3"],
        expected: constructorAnswers("ws/old/Gadget.php"),
      },
      {
        ...REMAP,
        gotos: ["ws/new/Gadget.php:3", "ws/isolated/own/Gadget.php:3"],
        expected: constructorAnswers("ws/new/Gadget.php"),
      },
      { ...HIDE, gotos: ["not_found", "ws/isolated/own/Gadget.php:3"], expected: constructorAnswers(null) },
      {
        ...SHOW,
        gotos: ["ws/new/Gadget.php:3", "ws/isolated/own/Gadget.php:3"],
        expected: constructorAnswers("ws/new/Gadget.php"),
      },
    ],
  },
  {
    // A nested workspace picks one of two modules that declare the same module path.
    language: "Go",
    discovery: "git tracked",
    files: {
      "go.mod": goMod("example.com/outside"),
      "ws/go.work": goWorkspace("alpha"),
      "ws/app/go.mod": goMod("example.com/app"),
      "ws/app/main.go":
        'package main\n\nimport calc "example.com/lib/calc"\n\nfunc Run() int { return calc.Add(1, 2) }\n',
      "ws/alpha/go.mod": goMod("example.com/lib"),
      "ws/alpha/calc/add.go": goAdd(1),
      "ws/bravo/go.mod": goMod("example.com/lib"),
      "ws/bravo/calc/add.go": goAdd(2),
      "ws/other/go.mod": goMod("example.com/other"),
      "ws/other/calc/add.go": goAdd(3),
    },
    probe: {
      uses: [{ file: "ws/app/main.go", line: 5, token: "Add" }],
      declarations: ["alpha", "bravo", "other"].map((module) => ({
        file: `ws/${module}/calc/add.go`,
        line: 3,
        token: "Add",
      })),
      rename: true,
      newName: "Plus",
      detail: true,
    },
    steps: [
      { name: "seed", gotos: ["ws/alpha/calc/add.go:3"] },
      {
        name: "switch the workspace from alpha to bravo",
        write: { "ws/go.work": goWorkspace("bravo") },
        gotos: ["ws/bravo/calc/add.go:3"],
      },
      { name: "rename bravo's go.mod away", move: ["ws/bravo/go.mod", "ws/bravo/go.mod.old"], gotos: ["not_found"] },
      { name: "rename it back", move: ["ws/bravo/go.mod.old", "ws/bravo/go.mod"], gotos: ["ws/bravo/calc/add.go:3"] },
    ],
  },
  ...SIBLING_GO_CASES,
  {
    // A static call into another Maven module, which only a project without app's build file reaches.
    language: "Java",
    discovery: "git tracked",
    files: {
      "app/pom.xml": "<project/>\n",
      "lib/pom.xml": "<project/>\n",
      "other/pom.xml": "<project/>\n",
      [JAVA_STATIC_USE]: "package app;\nimport lib.Helper;\npublic class Use { int run() { return Helper.ping(); } }\n",
      [JAVA_LIB_HELPER]: javaHelper("lib", 1),
      [JAVA_OTHER_HELPER]: javaHelper("other", 2),
    },
    probe: {
      uses: [ping(JAVA_STATIC_USE, 3)],
      declarations: [ping(JAVA_LIB_HELPER, 2), ping(JAVA_OTHER_HELPER, 2)],
      rename: true,
      newName: "pong",
      detail: true,
    },
    steps: [
      { name: "seed", gotos: ["not_found"], expected: JAVA_UNREACHED },
      {
        name: "delete app/pom.xml",
        remove: ["app/pom.xml"],
        gotos: [`${JAVA_LIB_HELPER}:2`],
        expected: JAVA_REACHED,
      },
      {
        name: "restore it",
        write: { "app/pom.xml": "<project/>\n" },
        gotos: ["not_found"],
        expected: JAVA_UNREACHED,
      },
    ],
  },
  {
    // A call through a typed local into another Gradle module.
    language: "Kotlin",
    discovery: "git tracked",
    files: {
      "app/build.gradle.kts": GRADLE_SCRIPT,
      "lib/build.gradle.kts": GRADLE_SCRIPT,
      "app/Main.kt":
        "package app\nimport lib.Helper\nfun main(): Int {\n  val helper: Helper = Helper()\n  return helper.ping()\n}\n",
      "lib/Helper.kt": kotlinHelper("lib", 1),
      "other/Helper.kt": kotlinHelper("other", 2),
    },
    probe: {
      uses: [ping("app/Main.kt", 5)],
      declarations: [ping("lib/Helper.kt", 2), ping("other/Helper.kt", 2)],
      rename: true,
      newName: "pong",
      detail: true,
    },
    steps: [
      { name: "seed", gotos: ["not_found"], expected: KOTLIN_UNREACHED },
      {
        name: "delete app/build.gradle.kts",
        remove: ["app/build.gradle.kts"],
        gotos: ["lib/Helper.kt:2"],
        expected: KOTLIN_REACHED,
      },
      {
        name: "add a Gradle settings script to app",
        write: { "app/settings.gradle.kts": 'rootProject.name = "app"\n' },
        gotos: ["not_found"],
        expected: KOTLIN_UNREACHED,
      },
      {
        name: "delete it",
        remove: ["app/settings.gradle.kts"],
        gotos: ["lib/Helper.kt:2"],
        expected: KOTLIN_REACHED,
      },
    ],
  },
  {
    // Two root targets of one prefix, which the root composer.json maps in turn, and an importer that its own
    // composer.json maps to its own class.
    language: "PHP root",
    discovery: "git tracked",
    files: ROOT_COMPOSER_FILES,
    probe: {
      uses: ROOT_VIEWS.flatMap((file) => [ping(file, 4), newGadget(file)]),
      declarations: ROOT_TARGETS.flatMap((file) => [ping(file, 3), gadgetClass(file)]),
      rename: true,
      newName: "Renamed",
      detail: true,
    },
    steps: [
      { name: "seed", gotos: rootGotos("old"), expected: rootComposerAnswers("old") },
      {
        name: "point the root prefix at its other target",
        write: { "composer.json": composer("Lib", "new/") },
        gotos: rootGotos("new"),
        expected: rootComposerAnswers("new"),
      },
      {
        name: "point it back",
        write: { "composer.json": composer("Lib", "old/") },
        gotos: rootGotos("old"),
        expected: rootComposerAnswers("old"),
      },
    ],
  },
  {
    // One update that hides one mapped importer and points the prefix, which both of them read, at the other target.
    language: "PHP hide and remap",
    discovery: "git untracked",
    options: COMPOSER_OPTIONS,
    files: NESTED_FILES,
    probe: NESTED_PROBE,
    steps: [
      gadgetStep("seed", {}, nestedBinding(NESTED_OLD)),
      gadgetStep(
        "hide one importer and point the prefix at its other target",
        { write: { "nested/composer.json": composer("Lib", "../deploy/new/"), ".gitignore": "nested/one.inc\n" } },
        { "nested/two.inc": NESTED_NEW, "nested/isolated/view.php": NESTED_OWN },
      ),
      gadgetStep("show it", { remove: [".gitignore"] }, nestedBinding(NESTED_NEW)),
      gadgetStep(
        "hide both importers and point the prefix back",
        { write: { "nested/composer.json": composer("Lib", "../deploy/old/"), ".gitignore": "nested/*.inc\n" } },
        { "nested/isolated/view.php": NESTED_OWN },
      ),
      gadgetStep("show both", { remove: [".gitignore"] }, nestedBinding(NESTED_OLD)),
    ],
  },
  {
    // Deleting the nested composer.json hands its importers to the root composer.json, which maps the same prefix to
    // the other target. The isolated decoy keeps its own composer.json.
    language: "PHP nested delete",
    discovery: "git untracked",
    options: COMPOSER_OPTIONS,
    files: {
      ...NESTED_FILES,
      "composer.json": composer("Lib", "deploy/new/"),
      "public/view.php": gadgetUse("Public"),
    },
    probe: gadgetProbe(["public/view.php", ...NESTED_VIEWS], NESTED_TARGETS),
    steps: [
      gadgetStep("seed", {}, { "public/view.php": NESTED_NEW, ...nestedBinding(NESTED_OLD) }, true),
      gadgetStep(
        "delete the nested composer.json",
        { remove: ["nested/composer.json"] },
        { "public/view.php": NESTED_NEW, ...nestedBinding(NESTED_NEW) },
        true,
      ),
      gadgetStep(
        "restore it",
        { write: { "nested/composer.json": composer("Lib", "../deploy/old/") } },
        { "public/view.php": NESTED_NEW, ...nestedBinding(NESTED_OLD) },
        true,
      ),
    ],
  },
  {
    // The importer's two classes move between the copies of the manifests above its package as they are edited, added,
    // and deleted, until no manifest reaches them.
    language: "PHP manifests above, nearest first",
    discovery: "git tracked",
    files: ANCESTOR_FILES,
    reopensDatabase: true,
    timeout: 120_000,
    probe: ANCESTOR_PROBE,
    steps: [
      ancestorStep("seed", {}, ["middle", "middle"]),
      ancestorStep(
        "point the middle manifest at directories without the classes",
        { write: { [ANCESTOR_MIDDLE]: ANCESTOR_MIDDLE_ELSEWHERE } },
        ["root", "root"],
      ),
      ancestorStep("point it back", { write: { [ANCESTOR_MIDDLE]: ANCESTOR_MIDDLE_MANIFEST } }, ["middle", "middle"]),
      ancestorStep("delete the middle manifest", { remove: [ANCESTOR_MIDDLE] }, ["root", "root"]),
      ancestorStep("add it back", { write: { [ANCESTOR_MIDDLE]: ANCESTOR_MIDDLE_MANIFEST } }, ["middle", "middle"]),
      ancestorStep(
        "point the root manifest at directories without the classes",
        { write: { "composer.json": ANCESTOR_ROOT_ELSEWHERE } },
        ["middle", "middle"],
      ),
      ancestorStep("delete the middle manifest", { remove: [ANCESTOR_MIDDLE] }, [null, null]),
      ancestorStep("restore the root manifest", { write: { "composer.json": ANCESTOR_ROOT_MANIFEST } }, [
        "root",
        "root",
      ]),
      ancestorStep("add the middle manifest", { write: { [ANCESTOR_MIDDLE]: ANCESTOR_MIDDLE_MANIFEST } }, [
        "middle",
        "middle",
      ]),
      ancestorStep("delete the root manifest", { remove: ["composer.json"] }, ["middle", "middle"]),
      ancestorStep("delete the middle manifest", { remove: [ANCESTOR_MIDDLE] }, [null, null]),
      ancestorStep(
        "restore both manifests",
        { write: { "composer.json": ANCESTOR_ROOT_MANIFEST, [ANCESTOR_MIDDLE]: ANCESTOR_MIDDLE_MANIFEST } },
        ["middle", "middle"],
      ),
    ],
  },
  {
    // An ordinary edit of the replace directive that points a module path at another module.
    language: "Go replace",
    discovery: "git tracked",
    files: {
      "ws/app/go.mod": replacedLibrary("alpha"),
      "ws/app/main.go":
        'package main\n\nimport calc "example.com/lib/calc"\n\nfunc Run() int { return calc.Add(1, 2) }\n',
      "ws/alpha/go.mod": goMod("example.com/lib"),
      "ws/alpha/calc/add.go": goAdd(1),
      "ws/bravo/go.mod": goMod("example.com/lib"),
      "ws/bravo/calc/add.go": goAdd(2),
      "ws/other/go.mod": goMod("example.com/other"),
      "ws/other/calc/add.go": goAdd(3),
    },
    probe: {
      uses: [{ file: "ws/app/main.go", line: 5, token: "Add" }],
      declarations: ["alpha", "bravo", "other"].map((module) => ({
        file: `ws/${module}/calc/add.go`,
        line: 3,
        token: "Add",
      })),
      rename: true,
      newName: "Plus",
      detail: true,
    },
    steps: [
      { name: "seed", gotos: ["ws/alpha/calc/add.go:3"], expected: workspaceAnswers("alpha") },
      {
        name: "point the replace directive at bravo",
        write: { "ws/app/go.mod": replacedLibrary("bravo") },
        gotos: ["ws/bravo/calc/add.go:3"],
        expected: workspaceAnswers("bravo"),
      },
      {
        name: "point it back at alpha",
        write: { "ws/app/go.mod": replacedLibrary("alpha") },
        gotos: ["ws/alpha/calc/add.go:3"],
        expected: workspaceAnswers("alpha"),
      },
    ],
  },
];

/**
 * Each warm build of a project built with `options`, as the snapshot consumers read, and an agent session's own, and
 * with `reopensDatabase`, a disk update that opens the cache database again before it.
 */
function warmSnapshots(options: BuildOptions = {}, reopensDatabase?: true) {
  const fromIndex = warmBuildsWith(options).map((warm) => ({
    name: warm.name,
    snapshot: async (root: string) => await snapshotOf(root, await warm.build(root, { timings: {} })),
  }));
  const session = {
    name: "agent session update",
    snapshot: async (root: string) =>
      await createAgentSession({ root, buildOptions: { ...SETTINGS, ...options, cache: "disk" } }).loadProject(),
  };
  const reopened = {
    name: "disk update after closing the cache database",
    snapshot: async (root: string) => {
      closeDiskCacheDatabase(root);
      const index = await buildProjectIndexIncremental(root, { ...SETTINGS, ...options, cache: "disk" });
      return await snapshotOf(root, index);
    },
  };
  return reopensDatabase ? [...fromIndex, session, reopened] : [...fromIndex, session];
}

/** A go-to-definition answer without its column. */
const gotoLine = (answer: string): string => answer.replace(/:\d+$/, "");

/** What consumers answer about the sites of `probe` in `snapshot`, with every detailed `instantiates` edge. */
async function consumerAnswers(
  root: string,
  snapshot: AgentProjectSnapshot,
  probe: ProbeSites,
): Promise<ConsumerAnswers> {
  return {
    ...(await probeAnswers(root, snapshot, probe)),
    instantiates: detailedEdges(root, snapshot.symbolGraph, "instantiates"),
  };
}

describe("consumers answer like a cold build once a manifest changes", () => {
  for (const original of CONSUMER_CASES) {
    const consumer = scopedJvm(original.language) ? jvmConsumer(original.language) : original;
    describe(consumer.language, () => {
      it.each(warmSnapshots(consumer.options, consumer.reopensDatabase))(
        "answers every use and declaration like a cold build ($name)",
        async ({ snapshot }) => {
          const root = await createProject(consumer.files, consumer.discovery);
          for (const step of consumer.steps) {
            await writeFiles(root, step.write ?? {});
            for (const file of step.remove ?? []) await fsp.rm(path.join(root, file));
            if (step.move) await moveFile(root, ...step.move);
            const answers = await consumerAnswers(root, await snapshot(root), consumer.probe);
            const cold = await consumerAnswers(root, await coldSnapshot(root, consumer.options), consumer.probe);
            expect(answers, step.name).toEqual(cold);
            expect(answers.gotos.map(gotoLine), step.name).toEqual(step.gotos);
            if (step.expected) expect(answers, step.name).toMatchObject(step.expected);
          }
        },
        consumer.timeout,
      );
    });
  }
});

describe("a manifest edited without a change to its size or modification time, against a saved detailed graph", () => {
  const CASES = [
    {
      language: "PHP",
      files: NESTED_FILES,
      options: COMPOSER_OPTIONS,
      probe: NESTED_PROBE,
      manifest: "nested/composer.json",
      editedBytes: composer("Lib", "../deploy/new/"),
      seeded: {
        gotos: gadgetGotos(NESTED_VIEWS, nestedBinding(NESTED_OLD)),
        answers: gadgetAnswers(NESTED_TARGETS, NESTED_VIEWS, nestedBinding(NESTED_OLD)),
      },
      edited: {
        gotos: gadgetGotos(NESTED_VIEWS, nestedBinding(NESTED_NEW)),
        answers: gadgetAnswers(NESTED_TARGETS, NESTED_VIEWS, nestedBinding(NESTED_NEW)),
      },
    },
    {
      language: "Go",
      files: consumerCase("Go").files,
      options: {},
      probe: consumerCase("Go").probe,
      manifest: "ws/go.work",
      editedBytes: goWorkspace("bravo"),
      seeded: { gotos: ["ws/alpha/calc/add.go:3"], answers: workspaceAnswers("alpha") },
      edited: { gotos: ["ws/bravo/calc/add.go:3"], answers: workspaceAnswers("bravo") },
    },
  ] as const;

  it.each(CASES)(
    "serves no saved graph of the old manifest once strict signatures show the edit ($language)",
    async ({ files, options, probe, manifest, editedBytes, seeded, edited }) => {
      const root = await createProject(files, "no git");
      for (const file of Object.keys(files)) await fsp.utimes(path.join(root, file), STAMP, STAMP);
      const settings: BuildOptions = { ...SETTINGS, ...options, cache: "disk", cacheStrict: true };
      const load = async () =>
        await createAgentSession({ root, buildOptions: settings }).loadProject({ symbolGraph: "eager" });
      const expectAnswers = async (
        step: string,
        snapshot: AgentProjectSnapshot,
        expected: { gotos: readonly string[]; answers: Partial<ConsumerAnswers> },
      ) => {
        const answers = await consumerAnswers(root, snapshot, probe);
        expect(answers, step).toEqual(await consumerAnswers(root, await coldSnapshot(root, settings), probe));
        expect(answers.gotos.map(gotoLine), step).toEqual(expected.gotos);
        expect(answers, step).toMatchObject(expected.answers);
      };
      await expectAnswers("seed", await load(), seeded);
      const savedGraph = await fsp.readFile(detailedSidecarPath(root));

      // The edit has the size and modification time that the manifest had when the graph was saved.
      const manifestPath = path.join(root, manifest);
      const before = await fsp.stat(manifestPath);
      await fsp.writeFile(manifestPath, editedBytes);
      await fsp.utimes(manifestPath, STAMP, STAMP);
      const after = await fsp.stat(manifestPath);
      expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);

      const named = { files: [manifestPath] };
      expect(await buildGraphDelta(root, { ...settings, ...named })).toStrictEqual({
        changedFiles: [manifest],
        added: [],
        removed: [],
        requiresFullGraph: true,
      });
      // The update does not rewrite the saved graph; a later process must not accept it for the edited manifest.
      expect(await fsp.readFile(detailedSidecarPath(root))).toEqual(savedGraph);
      clearMemoryCache();
      const builds = spyOnDetailedGraphBuilds();
      const reloaded = await load();
      expect(builds, "the later process builds the detailed graph again").toHaveBeenCalledTimes(1);
      await expectAnswers("after the edit, in a later process", reloaded, edited);
      const rebuiltGraph = await fsp.readFile(detailedSidecarPath(root));
      expect(rebuiltGraph).not.toEqual(savedGraph);

      // The same bytes again with the same stat: nothing changed, and the graph the process saved stays valid.
      await fsp.writeFile(manifestPath, editedBytes);
      await fsp.utimes(manifestPath, STAMP, STAMP);
      expect(await buildGraphDelta(root, { ...settings, ...named })).toStrictEqual({
        changedFiles: [manifest],
        added: [],
        removed: [],
      });
      expect(await fsp.readFile(detailedSidecarPath(root))).toEqual(rebuiltGraph);
      clearMemoryCache();
      builds.mockClear();
      const reread = await load();
      expect(builds, "the later process reads the saved graph").not.toHaveBeenCalled();
      await expectAnswers("after the same bytes, in a later process", reread, edited);
      expect(await fsp.readFile(detailedSidecarPath(root))).toEqual(rebuiltGraph);
    },
  );
});

/** Whether a path that differs only in letter case names the same file here, as on the default Windows and macOS volumes. */
const CASE_INSENSITIVE_FILE_SYSTEM = (() => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cg-scope-case-probe-"));
  try {
    fs.writeFileSync(path.join(directory, "probe.txt"), "");
    return fs.existsSync(path.join(directory, "PROBE.TXT"));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
})();

/** A change to a project and to the list of its files, which spells some of them in other letter case. */
type ListedStep = {
  name: string;
  write?: Record<string, string>;
  remove?: readonly string[];
  move?: readonly [from: string, to: string];
  /** Spellings the step adds to the list, and spellings it drops from it. */
  list?: readonly string[];
  unlist?: readonly string[];
  /** Where go-to-definition lands from each use, as `file:line`, or the status it reports. */
  gotos: readonly string[];
  /** Answers pinned exactly; every answer also equals a cold build's. */
  expected?: Partial<ConsumerAnswers>;
};

/**
 * A project, and a list of its files that spells the directory of a manifest and of the files it governs two ways,
 * which name one directory on a case-insensitive file system.
 */
type MixedCaseList = {
  language: string;
  files: Record<string, string>;
  /** The other spelling of each file the list spells differently. */
  respelled: Record<string, string>;
  probe: ProbeSites;
  steps: readonly ListedStep[];
};

/** The files and sites of the consumer case of `language`. */
function consumerCase(language: string): ConsumerCase {
  const found = CONSUMER_CASES.find((candidate) => candidate.language === language);
  if (!found) throw new Error(`No ${language} consumer case`);
  return found;
}

const MIXED_CASE_LISTS: readonly MixedCaseList[] = [
  {
    language: "PHP",
    files: {
      "Nested/composer.json": composer("Lib", "old/"),
      "Nested/read.php": gadgetUse("App"),
      "Nested/old/Gadget.php": gadget("Lib", 1),
      "Nested/new/Gadget.php": gadget("Lib", 2),
    },
    respelled: { "Nested/composer.json": "NESTED/composer.json" },
    probe: {
      uses: [ping("Nested/read.php", 4), newGadget("Nested/read.php")],
      declarations: ["Nested/old/Gadget.php", "Nested/new/Gadget.php"].flatMap((file) => [
        ping(file, 3),
        gadgetClass(file),
      ]),
      rename: true,
      newName: "Renamed",
      detail: true,
    },
    steps: [
      { name: "seed", gotos: ["Nested/old/Gadget.php:3", "Nested/old/Gadget.php:3"] },
      {
        name: "point the prefix at its other target",
        write: { "Nested/composer.json": composer("Lib", "new/") },
        gotos: ["Nested/new/Gadget.php:3", "Nested/new/Gadget.php:3"],
      },
    ],
  },
  {
    language: "Go",
    files: {
      "Workspace/go.mod": replacedLibrary("old"),
      "Workspace/main.go": 'package main\n\nimport "example.com/lib"\n\nfunc main() { lib.Run() }\n',
      "old/go.mod": goMod("example.com/lib"),
      "old/lib.go": "package lib\n\nfunc Run() {}\n",
      "new/go.mod": goMod("example.com/lib"),
      "new/lib.go": "package lib\n\nfunc Run() {}\n",
    },
    respelled: { "Workspace/main.go": "WORKSPACE/main.go" },
    probe: {
      uses: [{ file: "WORKSPACE/main.go", line: 5, token: "Run" }],
      declarations: ["old/lib.go", "new/lib.go"].map((file) => ({ file, line: 3, token: "Run" })),
      rename: true,
      newName: "Execute",
      detail: true,
    },
    steps: [
      { name: "seed", gotos: ["old/lib.go:3"] },
      { name: "replace the library", write: { "Workspace/go.mod": replacedLibrary("new") }, gotos: ["new/lib.go:3"] },
    ],
  },
  {
    // The workspace and the selected member's go.mod listed in other letter case than the files they govern.
    language: "Go workspace",
    files: consumerCase("Go").files,
    respelled: { "ws/go.work": "WS/go.work", "ws/bravo/go.mod": "Ws/BRAVO/go.mod" },
    probe: consumerCase("Go").probe,
    steps: [
      { name: "seed", gotos: ["ws/alpha/calc/add.go:3"], expected: workspaceAnswers("alpha") },
      {
        name: "switch the workspace from alpha to bravo",
        write: { "ws/go.work": goWorkspace("bravo") },
        gotos: ["ws/bravo/calc/add.go:3"],
        expected: workspaceAnswers("bravo"),
      },
      {
        name: "rename bravo's go.mod away",
        move: ["ws/bravo/go.mod", "ws/bravo/go.mod.old"],
        unlist: ["Ws/BRAVO/go.mod"],
        gotos: ["not_found"],
        expected: workspaceAnswers(null),
      },
      {
        name: "rename it back",
        move: ["ws/bravo/go.mod.old", "ws/bravo/go.mod"],
        list: ["Ws/BRAVO/go.mod"],
        gotos: ["ws/bravo/calc/add.go:3"],
        expected: workspaceAnswers("bravo"),
      },
      {
        name: "switch it back to alpha",
        write: { "ws/go.work": goWorkspace("alpha") },
        gotos: ["ws/alpha/calc/add.go:3"],
        expected: workspaceAnswers("alpha"),
      },
    ],
  },
  {
    language: "Java",
    files: consumerCase("Java").files,
    respelled: { "app/pom.xml": "APP/pom.xml" },
    probe: consumerCase("Java").probe,
    steps: [
      { name: "seed", gotos: ["not_found"], expected: JAVA_UNREACHED },
      {
        name: "delete app/pom.xml",
        remove: ["app/pom.xml"],
        unlist: ["APP/pom.xml"],
        gotos: [`${JAVA_LIB_HELPER}:2`],
        expected: JAVA_REACHED,
      },
      {
        name: "restore it",
        write: { "app/pom.xml": "<project/>\n" },
        list: ["APP/pom.xml"],
        gotos: ["not_found"],
        expected: JAVA_UNREACHED,
      },
    ],
  },
  {
    language: "Kotlin",
    files: consumerCase("Kotlin").files,
    respelled: { "app/build.gradle.kts": "APP/build.gradle.kts" },
    probe: consumerCase("Kotlin").probe,
    steps: [
      { name: "seed", gotos: ["not_found"], expected: KOTLIN_UNREACHED },
      {
        name: "delete app/build.gradle.kts",
        remove: ["app/build.gradle.kts"],
        unlist: ["APP/build.gradle.kts"],
        gotos: ["lib/Helper.kt:2"],
        expected: KOTLIN_REACHED,
      },
      {
        name: "add a Gradle settings script to app",
        write: { "app/settings.gradle.kts": 'rootProject.name = "app"\n' },
        list: ["APP/settings.gradle.kts"],
        gotos: ["not_found"],
        expected: KOTLIN_UNREACHED,
      },
      {
        name: "delete it",
        remove: ["app/settings.gradle.kts"],
        unlist: ["APP/settings.gradle.kts"],
        gotos: ["lib/Helper.kt:2"],
        expected: KOTLIN_REACHED,
      },
    ],
  },
];

/** A file list that a full build of `project` lists, and what a build of it in `cache` answers after each step. */
async function followsListedSteps(
  cache: "memory" | "disk",
  project: {
    files: Record<string, string>;
    listed: Set<string>;
    probe: ProbeSites;
    steps: readonly ListedStep[];
  },
): Promise<void> {
  const root = await createProject(project.files, "no git");
  const answers = async (options: BuildOptions): Promise<ConsumerAnswers> => {
    const files = [...project.listed].map((file) => path.join(root, file));
    const index = await buildProjectIndexFromFiles(root, files, { ...SETTINGS, ...options });
    return await consumerAnswers(root, await snapshotOf(root, index), project.probe);
  };
  for (const step of project.steps) {
    await writeFiles(root, step.write ?? {});
    for (const file of step.remove ?? []) await fsp.rm(path.join(root, file));
    if (step.move) await moveFile(root, ...step.move);
    for (const file of step.unlist ?? []) project.listed.delete(file);
    for (const file of step.list ?? []) project.listed.add(file);
    const warm = await answers({ cache });
    const cold = await answers({ cache: "off" });
    expect(warm, step.name).toEqual(cold);
    expect(warm.gotos.map(gotoLine), step.name).toEqual(step.gotos);
    if (step.expected) expect(warm, step.name).toMatchObject(step.expected);
    if (cache !== "disk") continue;
    // A later process reads what the build wrote to the disk cache.
    clearMemoryCache();
    expect(await answers({ cache }), `${step.name}, in a later process`).toEqual(cold);
  }
}

describe.skipIf(!CASE_INSENSITIVE_FILE_SYSTEM)("a full build of a file list that spells one directory two ways", () => {
  for (const mixed of MIXED_CASE_LISTS) {
    it.each(["memory", "disk"] as const)(
      `follows its manifests like a cold build (${mixed.language}, %s cache)`,
      async (cache) => {
        const rust = scopedJvm(mixed.language);
        const scenario = rust ? jvmConsumer(mixed.language) : mixed;
        const alternate = (file: string) => (file.startsWith("app/") ? `APP/${file.slice(4)}` : file);
        await followsListedSteps(cache, {
          files: scenario.files,
          listed: new Set(Object.keys(scenario.files).map((file) => mixed.respelled[file] ?? file)),
          probe: scenario.probe,
          steps: scenario.steps.map((step) =>
            rust
              ? {
                  ...step,
                  list: Object.keys(step.write ?? {}).map(alternate),
                  unlist: (step.remove ?? []).map(alternate),
                }
              : step,
          ),
        });
      },
    );
  }
});

// The go.work text and the sibling go.mod come from the confined reads of the listed files, with no other spelling of
// any path, so this runs on every file system.
describe("a full build of a file list whose go.work names a sibling module", () => {
  it.each(["memory", "disk"] as const)("follows the sibling's go.mod like a cold build (%s cache)", async (cache) => {
    const consumer = consumerCase("Go sibling workspace member, no git");
    const [sibling, fallback] = SIBLING_GO_TARGETS;
    const member = goMod("example.com/lib");
    const step = (
      name: string,
      selected: string | null,
      change: Pick<ListedStep, "write" | "remove" | "list" | "unlist"> = {},
    ): ListedStep => ({
      name,
      ...change,
      gotos: [selected === null ? "not_found" : `${selected}:3`],
      expected: goCallAnswers(selected, SIBLING_GO_TARGETS),
    });
    await followsListedSteps(cache, {
      files: consumer.files,
      listed: new Set(Object.keys(consumer.files)),
      probe: consumer.probe,
      steps: [
        step("seed", sibling),
        step("rename the sibling module", null, { write: { [SIBLING_GO_MANIFEST]: goMod("example.com/workspace") } }),
        step("restore the original module path", sibling, { write: { [SIBLING_GO_MANIFEST]: member } }),
        step("delete the sibling's go.mod", fallback, { remove: [SIBLING_GO_MANIFEST], unlist: [SIBLING_GO_MANIFEST] }),
        step("restore it", sibling, { write: { [SIBLING_GO_MANIFEST]: member }, list: [SIBLING_GO_MANIFEST] }),
      ],
    });
  });
});

/** The selected Go target of `ws/app/main.go`'s call, including reference and rename exclusions for other targets. */
function goCallAnswers(selected: string | null, targets: readonly string[]): Partial<ConsumerAnswers> {
  const sitesOf = (file: string): string[] =>
    [`${file}:3:6`, ...(file === selected ? ["ws/app/main.go:5:30"] : [])].sort();
  const unaccountedOccurrence = selected === null ? "ws/app/main.go:5:30" : undefined;
  return {
    gotos: [selected === null ? "not_found" : `${selected}:3:6`],
    references: targets.map((file) => ({
      coverage: unaccountedOccurrence ? "partial" : "complete",
      sites: sitesOf(file),
      ...(unaccountedOccurrence ? { unaccountedOccurrence } : {}),
    })),
    calls: selected === null ? [] : [`ws/app/main.go:Run -> ${selected}:Add @ws/app/main.go:5:25`],
    renames: targets.map((file) => ({
      safe: !unaccountedOccurrence,
      sites: sitesOf(file),
      warnings: unaccountedOccurrence ? [`unaccounted_occurrence:${unaccountedOccurrence}`] : [],
    })),
  };
}

function workspaceAnswers(selected: string | null): Partial<ConsumerAnswers> {
  return goCallAnswers(
    selected === null ? null : `ws/${selected}/calc/add.go`,
    ["alpha", "bravo", "other"].map((module) => `ws/${module}/calc/add.go`),
  );
}

/** A change an agent session sees, the files it reports as changed, and the target the call binds afterward. */
type SessionStep = {
  name: string;
  change: (root: string) => Promise<void>;
  changedFiles: readonly string[];
  selected: string | null;
};

/**
 * One long-lived session that refreshes itself after each step: every answer equals a cold build's and a new
 * session's, and carries the `selected` target of `answersFor`.
 */
async function followsInSession(
  consumer: ConsumerCase,
  seeded: string | null,
  answersFor: (selected: string | null) => Partial<ConsumerAnswers>,
  steps: readonly SessionStep[],
): Promise<void> {
  const root = await createProject(consumer.files, "git tracked");
  const buildOptions: BuildOptions = { ...SETTINGS, cache: "disk" };
  const session = createAgentSession({ root, buildOptions, freshness: { policy: "auto" } });
  const expectAnswers = async (step: string, live: AgentProjectSnapshot, selected: string | null) => {
    const answers = await consumerAnswers(root, live, consumer.probe);
    expect(answers, step).toEqual(await consumerAnswers(root, await coldSnapshot(root), consumer.probe));
    const reopened = await createAgentSession({ root, buildOptions }).loadProject();
    expect(await consumerAnswers(root, reopened, consumer.probe), step).toEqual(answers);
    expect(answers, step).toMatchObject(answersFor(selected));
  };
  await expectAnswers("seed", await session.loadProject(), seeded);
  for (const step of steps) {
    await step.change(root);
    session.markChanged?.();
    expect(await session.checkFreshness?.(), step.name).toEqual({
      state: "refreshed",
      changedFiles: step.changedFiles,
    });
    await expectAnswers(step.name, await session.loadProject(), step.selected);
  }
}

describe("an agent session that refreshes itself", () => {
  it("follows a go.work that switches its module and back, like a cold build and a new session", async () => {
    const consumer = CONSUMER_CASES.find((candidate) => candidate.language === "Go");
    if (!consumer) throw new Error("No Go consumer case");
    await followsInSession(consumer, "alpha", workspaceAnswers, [
      {
        name: "switch the workspace from alpha to bravo",
        change: (root) => writeFiles(root, { "ws/go.work": goWorkspace("bravo") }),
        changedFiles: ["ws/go.work"],
        selected: "bravo",
      },
      {
        name: "rename bravo's go.mod away",
        change: (root) => moveFile(root, "ws/bravo/go.mod", "ws/bravo/go.mod.old"),
        changedFiles: ["ws/bravo/go.mod"],
        selected: null,
      },
      {
        name: "rename it back",
        change: (root) => moveFile(root, "ws/bravo/go.mod.old", "ws/bravo/go.mod"),
        changedFiles: ["ws/bravo/go.mod"],
        selected: "bravo",
      },
      {
        name: "switch the workspace back to alpha",
        change: (root) => writeFiles(root, { "ws/go.work": goWorkspace("alpha") }),
        changedFiles: ["ws/go.work"],
        selected: "alpha",
      },
    ]);
  });

  it("follows a go.work that switches to another sibling module and edits that sibling, like a cold build", async () => {
    const [sibling, , other] = SIBLING_GO_TARGETS;
    const member = goMod("example.com/lib");
    const edit = (name: string, selected: string | null, file: string, content: string): SessionStep => ({
      name,
      change: (root) => writeFiles(root, { [file]: content }),
      changedFiles: [file],
      selected,
    });
    await followsInSession(
      consumerCase("Go sibling workspace member, git tracked"),
      sibling,
      (selected) => goCallAnswers(selected, SIBLING_GO_TARGETS),
      [
        edit("list a second sibling module that no go.work names", sibling, SECOND_SIBLING_GO_MANIFEST, member),
        edit("switch the workspace to the second sibling", other, "ws/go.work", siblingGoWork("../other")),
        edit("rename the second sibling's module", null, SECOND_SIBLING_GO_MANIFEST, goMod("example.com/workspace")),
        edit("restore the second sibling's module", other, SECOND_SIBLING_GO_MANIFEST, member),
        edit(
          "edit the first sibling, which the workspace no longer names",
          other,
          SIBLING_GO_MANIFEST,
          goMod("example.com/x"),
        ),
        edit("switch the workspace back to the first sibling", null, "ws/go.work", siblingGoWork("../shared")),
        edit("restore the first sibling's module", sibling, SIBLING_GO_MANIFEST, member),
      ],
    );
  });
});

describe("createScopeInputs", () => {
  const root = path.resolve("/virtual/project");
  const paths = createPathContext(root);
  const at = (relative: string): string => normalizePath(path.join(root, relative));
  const SOURCES = [
    "lib/main.php",
    "lib/sub/inner.php",
    "lib/view.ts",
    "public/index.php",
    "mod-a/src/A.java",
    "mod-b/src/B.kt",
    "src/Root.java",
    "ws/cmd/main.go",
    "ws/tools/t.go",
    "ws/unused/u.go",
    "other/x.go",
  ].map(at);
  const MANIFESTS = [
    "composer.json",
    "lib/composer.json",
    "lib/sub/composer.json",
    "mod-a/pom.xml",
    "mod-b/build.gradle",
    "mod-b/settings.gradle",
    "pom.xml",
    // A workspace and three modules below it, whichever of them it uses.
    "ws/go.work",
    "ws/go.mod",
    "ws/tools/go.mod",
    "ws/unused/go.mod",
    "other/go.mod",
    SIBLING_GO_MANIFEST,
  ].map(at);
  const WORKSPACE_FILES = ["ws/cmd/main.go", "ws/tools/t.go", "ws/unused/u.go"];
  const workspaceSource = (file: string): string | undefined =>
    file === at("ws/go.work") ? "go 1.21\n\nuse (\n\t.\n\t../shared\n)\n" : undefined;

  const FILES = [...SOURCES, ...MANIFESTS];
  const relative = (files: readonly string[]): string[] =>
    files.map((file) => normalizePath(path.relative(root, file))).sort();

  it("knows only the manifest names a language reads", () => {
    const names = ["composer.json", "pom.xml", "build.gradle.kts", "settings.gradle.kts", "go.work", "go.mod"];
    expect(names.filter((name) => isScopeManifest(`/project/${name}`))).toEqual(names);
    const files = ["/project/package.json", "/project/go.sum", "/project/a.php", "/project/lib/pom.xml"];
    expect(listIndexManifestFiles(files).scope).toEqual(["/project/lib/pom.xml"]);
  });

  describe("over the listed manifests", () => {
    /** Lookups over every source and manifest but `unlisted`, each manifest signed by `signature`. */
    const lookups = (options: { signature?: (file: string) => string; unlisted?: string } = {}): ScopeInputs =>
      createScopeInputs({
        paths,
        listedManifests: () => listIndexManifestFiles(FILES.filter((file) => file !== options.unlisted)).scope,
        signatureOf: (file) => options.signature?.(file) ?? "v1",
        readManifestSource: workspaceSource,
      });
    const governed = (scope: ScopeInputs, file: string, presenceChanged = false): string[] =>
      relative(scope.governedFiles([{ file: at(file), presenceChanged }], SOURCES));

    it("records the governing manifest's contents only for languages that read them", () => {
      const before = lookups();
      const editedFile = (file: string): boolean => file.endsWith("pom.xml") || file === at("lib/composer.json");
      const edited = lookups({ signature: (file) => (editedFile(file) ? "v2" : "v1") });
      expect(before.identity(at("lib/view.ts"))).toBeUndefined();
      expect(edited.identity(at("lib/main.php"))).not.toBe(before.identity(at("lib/main.php")));
      // A PHP file also reads every composer.json above its own, so the edit reaches the file below `lib/sub`.
      expect(edited.identity(at("lib/sub/inner.php"))).not.toBe(before.identity(at("lib/sub/inner.php")));
      expect(edited.identity(at("public/index.php"))).toBe(before.identity(at("public/index.php")));
      const rootEdited = lookups({ signature: (file) => (file === at("composer.json") ? "v2" : "v1") });
      for (const file of ["lib/main.php", "lib/sub/inner.php", "public/index.php"]) {
        expect(rootEdited.identity(at(file)), file).not.toBe(before.identity(at(file)));
      }
      // A Maven or Gradle file is not read: only which directory holds one counts.
      expect(edited.identity(at("mod-a/src/A.java"))).toBe(before.identity(at("mod-a/src/A.java")));
      expect(before.identity(at("mod-a/src/A.java"))).not.toBe(before.identity(at("src/Root.java")));
    });

    it("records every go.mod below a workspace for the files it governs, whether the workspace uses it or not", () => {
      const before = lookups();
      const identityAfterEdit = (manifest: string, file: string): string | undefined =>
        lookups({ signature: (signed) => (signed === at(manifest) ? "v2" : "v1") }).identity(at(file));
      expect(identityAfterEdit("ws/tools/go.mod", "ws/cmd/main.go")).not.toBe(before.identity(at("ws/cmd/main.go")));
      expect(identityAfterEdit("ws/unused/go.mod", "ws/cmd/main.go")).not.toBe(before.identity(at("ws/cmd/main.go")));
      expect(identityAfterEdit("other/go.mod", "other/x.go")).not.toBe(before.identity(at("other/x.go")));
      expect(identityAfterEdit("other/go.mod", "ws/cmd/main.go")).toBe(before.identity(at("ws/cmd/main.go")));
    });

    it("signs only listed sibling manifests in directories named by use", () => {
      const importer = at("ws/cmd/main.go");
      const sibling = at(SIBLING_GO_MANIFEST);
      const signature = (file: string): string => (file === sibling ? "v2" : "v1");
      const before = lookups().identity(importer);
      const unlisted = lookups({ unlisted: sibling });
      expect(lookups({ signature }).identity(importer)).not.toBe(before);
      expect(unlisted.identity(importer)).not.toBe(before);
      expect(lookups({ unlisted: sibling, signature }).identity(importer)).toBe(unlisted.identity(importer));
      expect(governed(lookups(), SIBLING_GO_MANIFEST)).toEqual(WORKSPACE_FILES);
      expect(governed(unlisted, SIBLING_GO_MANIFEST, true)).toEqual(WORKSPACE_FILES);
    });

    it("reads the go.work once, however many files and changed manifests ask what it names", () => {
      let reads = 0;
      const scope = createScopeInputs({
        paths,
        listedManifests: () => MANIFESTS,
        signatureOf: () => "v1",
        readManifestSource: (file) => {
          reads += 1;
          return workspaceSource(file);
        },
      });
      for (const file of [...WORKSPACE_FILES, "other/x.go"]) {
        scope.identity(at(file));
        scope.identity(at(file));
      }
      expect(reads, "after signing").toBe(1);
      for (const manifest of [SIBLING_GO_MANIFEST, "ws/tools/go.mod", "other/go.mod"]) {
        expect(governed(scope, manifest)).not.toEqual([]);
        expect(governed(scope, manifest, true)).not.toEqual([]);
      }
      expect(reads, "after deciding what each changed manifest governs").toBe(1);
    });

    it("re-extracts the files a changed manifest governs and no others", () => {
      const scope = lookups();
      // A PHP file reads its own composer.json and every one above it, so each change reaches every PHP file below it.
      expect(governed(scope, "lib/sub/composer.json")).toEqual(["lib/sub/inner.php"]);
      expect(governed(scope, "lib/composer.json")).toEqual(["lib/main.php", "lib/sub/inner.php"]);
      expect(governed(scope, "composer.json")).toEqual(["lib/main.php", "lib/sub/inner.php", "public/index.php"]);
      // An edit to a file no resolver reads, and a project-root build file, move no file to another build.
      expect(governed(scope, "mod-a/pom.xml")).toEqual([]);
      expect(governed(scope, "pom.xml", true)).toEqual([]);
      expect(governed(scope, "mod-a/pom.xml", true)).toEqual(["mod-a/src/A.java"]);
      // mod-b still holds another build file, so its files keep their build.
      expect(governed(scope, "mod-b/build.gradle", true)).toEqual([]);
      // A change to any go.mod below the workspace, used or not, or to the workspace, reaches every file it governs.
      expect(governed(scope, "ws/tools/go.mod")).toEqual(WORKSPACE_FILES);
      expect(governed(scope, "ws/unused/go.mod")).toEqual(WORKSPACE_FILES);
      expect(governed(scope, "ws/go.mod")).toEqual(WORKSPACE_FILES);
      expect(governed(scope, "ws/go.work", true)).toEqual(WORKSPACE_FILES);
      expect(governed(scope, "other/go.mod")).toEqual(["other/x.go"]);
    });

    it("re-extracts every PHP file below a deleted composer.json, its own or the one above its own", () => {
      const scope = lookups({ unlisted: at("lib/composer.json") });
      expect(governed(scope, "lib/composer.json", true)).toEqual(["lib/main.php", "lib/sub/inner.php"]);
    });
  });

  it("uses directory identity but signs the listed spelling and exact manifest basename", () => {
    const caseInsensitive = isFileIdentityCaseInsensitive();
    resetFileIdentityCaseSensitivityForTests(true);
    try {
      const manifest = at("NESTED/composer.json");
      const first = at("Nested/read.php");
      const second = at("NESTED/old/Gadget.php");
      const decoys = [at("Nested/Composer.json"), at("NESTED-decoy/composer.json")];
      const signed = (files: readonly string[], sources = [first, second]) => {
        const scope = createScopeInputs({
          paths,
          listedManifests: () => listIndexManifestFiles(files).scope,
          signatureOf: () => "v1",
        });
        return sources.map((file) => scope.identity(file));
      };
      const withManifest = signed([manifest, ...decoys]);
      expect(withManifest[0]).toBe(withManifest[1]);
      expect(signed([manifest], [second, first])).toEqual(withManifest);
      expect(signed(decoys)).toEqual(signed([]));
      expect(signed(decoys)).not.toEqual(withManifest);
      expect(signed([at("Nested/composer.json")])).not.toEqual(withManifest);
    } finally {
      resetFileIdentityCaseSensitivityForTests(caseInsensitive);
    }
  });
});

describe("module signatures and scope manifests", () => {
  it("tells a change of governing manifests apart from a change of the file", () => {
    const before = withScopeManifestIdentity("content:execution", "manifests-1");
    expect(differsOnlyInScopeManifests(before, withScopeManifestIdentity("content:execution", "manifests-2"))).toBe(
      true,
    );
    expect(differsOnlyInScopeManifests(before, before)).toBe(false);
    expect(differsOnlyInScopeManifests(before, withScopeManifestIdentity("edited:execution", "manifests-1"))).toBe(
      false,
    );
    // A language that starts reading manifests keeps the rest of the signature.
    expect(differsOnlyInScopeManifests("content:execution", before)).toBe(true);
    expect(withScopeManifestIdentity("content:execution", undefined)).toBe("content:execution");
    expect(scopeManifestIdentityOf(before)).toBe("manifests-1");
    expect(scopeManifestIdentityOf("content:execution")).toBeUndefined();
  });
});

describe("same-stat root manifest remaps invalidate stale saved detailed graphs", () => {
  it.each(["named update", "unnamed update", "direct reopen"] as const)(
    "rebuilds the saved detailed graph after a same-stat root composer.json remap with cacheStrict: false (%s)",
    async (mode) => {
      const files = {
        "composer.json": composer("Lib", "old/"),
        "public/view.php": gadgetUse("Client"),
        "old/Gadget.php": gadget("Lib", 1),
        "new/Gadget.php": gadget("Lib", 2),
        "isolated/composer.json": composer("Lib", "own/"),
        "isolated/view.php": gadgetUse("Isolated"),
        "isolated/own/Gadget.php": gadget("Lib", 3),
      };
      const root = await createProject(files, "no git");
      for (const file of Object.keys(files)) await fsp.utimes(path.join(root, file), STAMP, STAMP);
      const buildOptions: BuildOptions = { ...SETTINGS, cache: "disk", cacheStrict: false };
      const probe: ProbeSites = {
        uses: [ping("public/view.php", 4), newGadget("public/view.php"), ping("isolated/view.php", 4)],
        declarations: [
          ping("old/Gadget.php", 3),
          ping("new/Gadget.php", 3),
          gadgetClass("old/Gadget.php"),
          gadgetClass("new/Gadget.php"),
          ping("isolated/own/Gadget.php", 3),
        ],
        rename: true,
        newName: "surfaceArea",
        detail: true,
      };

      const seeded = await createAgentSession({ root, buildOptions }).loadProject();
      const seededIdentity = seeded.index.projectSnapshotIdentity;
      expect(seededIdentity).toBeDefined();
      const seededAnswers = await consumerAnswers(root, seeded, probe);
      expect(seededAnswers.calls).toContain("public/view.php:view -> old/Gadget.php:ping @public/view.php:4:39");
      expect(seededAnswers.instantiates).toContain(
        "public/view.php:create -> old/Gadget.php:Gadget @public/view.php:5:32",
      );

      const manifestPath = path.join(root, "composer.json");
      const beforeStat = await fsp.stat(manifestPath);
      await fsp.writeFile(manifestPath, composer("Lib", "new/"));
      await fsp.utimes(manifestPath, STAMP, STAMP);
      const afterStat = await fsp.stat(manifestPath);
      expect(afterStat.size).toBe(beforeStat.size);
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);

      if (mode === "named update") {
        const updated = await buildProjectIndexIncremental(root, { ...buildOptions, files: [manifestPath] });
        expect(updated.projectSnapshotIdentity).not.toBe(seededIdentity);
      } else if (mode === "unnamed update") {
        const updated = await buildProjectIndexIncremental(root, buildOptions);
        expect(updated.projectSnapshotIdentity).not.toBe(seededIdentity);
      }

      clearMemoryCache();
      closeDiskCacheDatabase(root);
      const rebuilds = spyOnDetailedGraphBuilds();
      const reopened = await createAgentSession({ root, buildOptions }).loadProject();
      expect(rebuilds).toHaveBeenCalledTimes(1);
      expect(reopened.index.projectSnapshotIdentity).not.toBe(seededIdentity);

      const cold = await coldSnapshot(root);
      const reopenedAnswers = await consumerAnswers(root, reopened, probe);
      const coldAnswers = await consumerAnswers(root, cold, probe);
      expect(reopenedAnswers).toEqual(coldAnswers);
      expect(reopenedAnswers.calls).toContain("public/view.php:view -> new/Gadget.php:ping @public/view.php:4:39");
      expect(reopenedAnswers.calls).not.toContain("public/view.php:view -> old/Gadget.php:ping @public/view.php:4:39");
      expect(reopenedAnswers.instantiates).toContain(
        "public/view.php:create -> new/Gadget.php:Gadget @public/view.php:5:32",
      );
      expect(reopenedAnswers.calls).toContain(
        "isolated/view.php:view -> isolated/own/Gadget.php:ping @isolated/view.php:4:39",
      );

      // The next reopened session reuses the refreshed detailed graph sidecar.
      clearMemoryCache();
      closeDiskCacheDatabase(root);
      rebuilds.mockClear();
      const secondReopen = await createAgentSession({ root, buildOptions }).loadProject();
      expect(rebuilds).not.toHaveBeenCalled();
      expect(await consumerAnswers(root, secondReopen, probe)).toEqual(coldAnswers);
    },
  );

  it("rebuilds the saved detailed graph after a same-stat root go.mod remap with cacheStrict: false", async () => {
    const files = {
      "go.mod": goMod("example.com/aaa"),
      "main.go": 'package main\n\nimport "example.com/aaa/util"\n\nfunc main() { util.Run() }\n',
      "util/run.go": "package util\n\nfunc Run() {}\n",
    };
    const root = await createProject(files, "no git");
    for (const file of Object.keys(files)) await fsp.utimes(path.join(root, file), STAMP, STAMP);
    const buildOptions: BuildOptions = { ...SETTINGS, cache: "disk", cacheStrict: false };

    const seeded = await createAgentSession({ root, buildOptions }).loadProject();
    expect(detailedEdges(root, seeded.symbolGraph, "calls")).toEqual(["main.go:main -> util/run.go:Run @main.go:5:15"]);

    const goModPath = path.join(root, "go.mod");
    const beforeStat = await fsp.stat(goModPath);
    await fsp.writeFile(goModPath, goMod("example.com/bbb"));
    await fsp.utimes(goModPath, STAMP, STAMP);
    const afterStat = await fsp.stat(goModPath);
    expect(afterStat.size).toBe(beforeStat.size);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);

    const updated = await buildProjectIndexIncremental(root, buildOptions);
    expect(updated.projectSnapshotIdentity).not.toBe(seeded.index.projectSnapshotIdentity);

    clearMemoryCache();
    closeDiskCacheDatabase(root);
    const rebuilds = spyOnDetailedGraphBuilds();
    const reopened = await createAgentSession({ root, buildOptions }).loadProject();
    expect(rebuilds).toHaveBeenCalledTimes(1);
    const cold = await coldSnapshot(root);
    expect(detailedEdges(root, reopened.symbolGraph, "calls")).toEqual(detailedEdges(root, cold.symbolGraph, "calls"));
    expect(detailedEdges(root, reopened.symbolGraph, "calls")).toEqual([]);
  });

  it.each([
    {
      label: "same-stat Maven comment edit",
      manifest: "app/pom.xml",
      before: "<project><!-- old --></project>\n",
      after: "<project><!-- new --></project>\n",
      files: {
        "app/Box.java": "class Box { static int ping() { return 1; } int use() { return ping(); } }\n",
      },
    },
    {
      label: "same-stat Gradle comment edit",
      manifest: "app/build.gradle.kts",
      before: 'plugins { kotlin("jvm") } // old\n',
      after: 'plugins { kotlin("jvm") } // new\n',
      files: {
        "app/Main.kt": "fun ping(): Int = 1\nfun run(): Int = ping()\n",
      },
    },
    {
      label: "same-stat unused composer.json remap",
      manifest: "unused/composer.json",
      before: composer("Unused", "old/"),
      after: composer("Unused", "new/"),
      files: {
        "composer.json": composer("Lib", "src/"),
        "public/view.php": gadgetUse("Client"),
        "src/Gadget.php": gadget("Lib", 1),
      },
    },
  ])(
    "keeps the saved detailed graph after a named $label that changes no governed bindings",
    async ({ manifest, before, after, files }) => {
      useTypeScriptEngine("detailed graph units", /same-stat Gradle comment edit/);
      const allFiles = { ...files, [manifest]: before };
      const root = await createProject(allFiles, "no git");
      for (const file of Object.keys(allFiles)) await fsp.utimes(path.join(root, file), STAMP, STAMP);
      const buildOptions: BuildOptions = { ...SETTINGS, cache: "disk", cacheStrict: false };

      const seeded = await createAgentSession({ root, buildOptions }).loadProject();
      const manifestPath = path.join(root, manifest);
      const beforeStat = await fsp.stat(manifestPath);
      await fsp.writeFile(manifestPath, after);
      await fsp.utimes(manifestPath, STAMP, STAMP);
      const afterStat = await fsp.stat(manifestPath);
      expect(afterStat.size).toBe(beforeStat.size);
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);

      const updated = await buildProjectIndexIncremental(root, { ...buildOptions, files: [manifestPath] });
      expect(updated.projectSnapshotIdentity).toBe(seeded.index.projectSnapshotIdentity);

      clearMemoryCache();
      closeDiskCacheDatabase(root);
      const rebuilds = spyOnDetailedGraphBuilds();
      const reopened = await createAgentSession({ root, buildOptions }).loadProject();
      expect(rebuilds).not.toHaveBeenCalled();
      const cold = await coldSnapshot(root);
      expect(detailedEdges(root, reopened.symbolGraph, "calls")).toEqual(
        detailedEdges(root, cold.symbolGraph, "calls"),
      );
    },
  );
});
