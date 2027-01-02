import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProjectIndex, buildProjectIndexIncremental } from "../src/index.js";
import * as buildCache from "../src/indexer/build-cache.js";
import { readResolverEnvironment, updateResolverConfigScope } from "../src/indexer/build-cache/resolver-environment.js";
import type { BuildReport, ProjectIndex } from "../src/indexer/types.js";
import { clearResolutionCaches } from "../src/util.js";
import * as tsconfig from "../src/util/resolution/tsconfig.js";
import {
  ALIAS_CLIENT,
  ALIAS_SOURCES,
  aliasConfig,
  expectAliasAnswers,
  expectReadSet,
  json,
  type AliasTarget,
} from "./helpers/config-consumers.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { edges, moveFile, snapshotOf, writeFiles } from "./helpers/warm-builds.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

// What an index build does with the TypeScript configs it resolves through costs file system calls on every update of
// every project, so the calls are pinned as well as the answers: an update that adds a source reads only what the added
// source reaches.

const roots = createTempRootRegistry();

afterEach(async () => {
  vi.restoreAllMocks();
  await roots.cleanup();
});

const SETTINGS = { threads: 1, logLevel: "silent" } as const;
const OPTIONS = { ...SETTINGS, cache: "disk" } as const;

describe("the config inputs that an update records for the files it added", () => {
  const ALIASES = { compilerOptions: { baseUrl: "..", paths: { "@basis/*": ["ordinary/*"] } } };
  const ROOT_CONFIG = json({ compilerOptions: { baseUrl: ".", paths: { "@basis/*": ["ordinary/*"] } } });

  type FoldCase = {
    name: string;
    files: Record<string, string>;
    known: string[];
    added: string[];
    /** Whether the added files reach a config that the known files did not. */
    reaches: boolean;
  };

  const CASES: readonly FoldCase[] = [
    {
      name: "a config that no known file reached, and the config it extends",
      files: {
        "tsconfig.json": ROOT_CONFIG,
        "ordinary/a.ts": "export const a = 1;\n",
        "other/tsconfig.json": json({ extends: "../config/alias.json" }),
        "config/alias.json": json(ALIASES),
        "other/added.ts": "export const added = 1;\n",
      },
      known: ["ordinary/a.ts"],
      added: ["other/added.ts"],
      reaches: true,
    },
    {
      name: "a directory below a config that a known file reached",
      files: {
        "tsconfig.json": ROOT_CONFIG,
        "ordinary/a.ts": "export const a = 1;\n",
        "ordinary/more/added.ts": "export const added = 1;\n",
      },
      known: ["ordinary/a.ts"],
      added: ["ordinary/more/added.ts"],
      reaches: false,
    },
    {
      name: "a second config that extends a config a known file already read",
      files: {
        "base.json": json(ALIASES),
        "a/tsconfig.json": json({ extends: "../base.json" }),
        "b/tsconfig.json": json({ extends: "../base.json" }),
        "a/known.ts": "export const known = 1;\n",
        "b/added.ts": "export const added = 1;\n",
      },
      known: ["a/known.ts"],
      added: ["b/added.ts"],
      reaches: true,
    },
    {
      name: "configs that extend targets which are not there",
      files: {
        "tsconfig.json": ROOT_CONFIG,
        "ordinary/a.ts": "export const a = 1;\n",
        "relative/tsconfig.json": json({ extends: "./missing.json" }),
        "package/tsconfig.json": json({ extends: "@team/config/shared.json" }),
        "relative/added.ts": "export const added = 1;\n",
        "package/added.ts": "export const added = 1;\n",
      },
      known: ["ordinary/a.ts"],
      added: ["relative/added.ts", "package/added.ts"],
      reaches: true,
    },
    {
      name: "a directory that no config governs",
      files: {
        "lib/a.ts": "export const a = 1;\n",
        "free/added.ts": "export const added = 1;\n",
      },
      known: ["lib/a.ts"],
      added: ["free/added.ts"],
      reaches: false,
    },
  ];

  it.each(CASES)("equal what a build over every file records: $name", async (fold) => {
    const root = await roots.create("cg-config-fold-");
    await writeFiles(root, fold.files);
    const absolute = (names: readonly string[]): string[] => names.map((name) => path.join(root, name));

    clearResolutionCaches();
    const environment = await readResolverEnvironment(root, absolute(fold.known), {}, undefined);
    const before = environment.configInputs?.signature;
    await updateResolverConfigScope(environment, root, absolute(fold.added), new Set(), {});

    clearResolutionCaches();
    const whole = await readResolverEnvironment(root, absolute([...fold.known, ...fold.added]), {}, undefined);

    expect(environment.configInputs).toEqual(whole.configInputs);
    expect(environment.fingerprint).toBe(whole.fingerprint);
    expect(environment.configInputs?.signature === before).toBe(!fold.reaches);
  });
});

describe("an update that adds the first source below a directory with a config no file reached", () => {
  /** `size` sources, each in a directory of its own, a package manifest for each four of them, and two more configs. */
  function projectFiles(size: number): Record<string, string> {
    const files: Record<string, string> = {
      "tsconfig.json": json({ compilerOptions: { baseUrl: ".", paths: { "@basis/*": ["ordinary/*"] } } }),
      // No source below `other/` has asked for this config, or for the config that it extends, yet.
      "other/tsconfig.json": json({ extends: "../config/alias.json" }),
      "config/alias.json": json({ compilerOptions: { baseUrl: "..", paths: { "@basis/*": ["ordinary/*"] } } }),
    };
    for (let index = 0; index < size; index += 1) {
      files[`ordinary/d${index}/entry.ts`] = `export const entry${index} = ${index};\n`;
      if (index % 4 === 0) {
        const dependencies = index ? { dependencies: { [`p${index - 4}`]: "*" } } : {};
        files[`packages/p${index}/package.json`] = json({ name: `p${index}`, ...dependencies });
      }
    }
    return files;
  }

  const TARGETS = [
    {
      name: "a config no file reached",
      added: "other/added.ts",
      configs: ["config/alias.json", "other/tsconfig.json"],
    },
    { name: "a config a file reached", added: "ordinary/more/added.ts", configs: [] },
  ] as const;
  const CASES = [8, 32].flatMap((size) => TARGETS.map((target) => ({ ...target, size })));

  it.each(CASES)(
    "looks once at the config of each directory, below $name in $size directories",
    async ({ size, added, configs }) => {
      const root = await roots.create("cg-config-added-source-");
      await writeFiles(root, projectFiles(size));
      await buildProjectIndexIncremental(root, OPTIONS);
      await writeFiles(root, { [added]: "export const addition = 1;\n" });

      const loads = vi.spyOn(tsconfig, "loadTsconfigResolutionFor");
      let updated: ProjectIndex;
      let loadCount: number;
      try {
        updated = await buildProjectIndexIncremental(root, OPTIONS);
        loadCount = loads.mock.calls.length;
      } finally {
        loads.mockRestore();
      }

      // One look at the config of each directory it began from, and one at the directory of the added file.
      expect.soft(loadCount).toBe(size + 1);

      const cold = await buildProjectIndex(root, { ...SETTINGS, cache: "memory" });
      expect(edges(updated, root)).toEqual(edges(cold, root));
      expect(updated.resolverConfigInputs?.signature).toBe(cold.resolverConfigInputs?.signature);
      const local = (file: string): string => path.relative(root, file).replaceAll("\\", "/");
      const readFiles = (updated.resolverConfigInputs?.readFiles ?? []).map(local);
      expect(readFiles).toEqual((cold.resolverConfigInputs?.readFiles ?? []).map(local));
      for (const config of configs) expect(readFiles).toContain(config);
    },
  );
});

describe("the configs an update reads as sources are added, renamed, deleted and restored", () => {
  // One client moves between directories. `src/` and `fresh/` have a config of their own, each extended through a file
  // that discovery does not list; `src/keep.ts` keeps `src/` in use. `app/` has no config, so the project's applies: it
  // sends the alias to `two`, as `src/` does, while `fresh/` sends it to `one`, so that every move of the client between
  // them changes where its import goes. The client starts below `fresh/`, so the first build reads that config.
  const FILES: Record<string, string> = {
    ...ALIAS_SOURCES,
    "tsconfig.json": json({ extends: "./configs/root.json" }),
    "configs/root.json": aliasConfig("..", "two"),
    "src/tsconfig.json": json({ extends: "./settings/base.json" }),
    "src/settings/base.json": aliasConfig("../..", "two"),
    "fresh/tsconfig.json": json({ extends: "./settings/base.json" }),
    "fresh/settings/base.json": aliasConfig("../..", "one"),
    "fresh/client.ts": ALIAS_CLIENT,
    "src/keep.ts": "export const keep = 1;\n",
  };

  type Step = {
    name: string;
    change: (root: string) => Promise<void>;
    client: string | null;
    target: AliasTarget;
  };

  const STEPS: readonly Step[] = [
    {
      name: "the first build, with the client below fresh/",
      change: async () => undefined,
      client: "fresh/client.ts",
      target: "one",
    },
    {
      name: "the client is renamed out of fresh/, where it is the only source, into a directory without a config",
      change: (root) => moveFile(root, "fresh/client.ts", "app/client.ts"),
      client: "app/client.ts",
      target: "two",
    },
    {
      name: "it is renamed back below fresh/",
      change: (root) => moveFile(root, "app/client.ts", "fresh/client.ts"),
      client: "fresh/client.ts",
      target: "one",
    },
    {
      name: "it is deleted, the only source below fresh/",
      change: (root) => fsp.rm(path.join(root, "fresh/client.ts")),
      client: null,
      target: "none",
    },
    {
      name: "it is added again, below src/",
      change: (root) => writeFiles(root, { "src/client.ts": ALIAS_CLIENT }),
      client: "src/client.ts",
      target: "two",
    },
    {
      name: "it is renamed into fresh/, whose config no file reached",
      change: (root) => moveFile(root, "src/client.ts", "fresh/client.ts"),
      client: "fresh/client.ts",
      target: "one",
    },
    {
      name: "it is renamed back below src/, leaving fresh/ without a source",
      change: (root) => moveFile(root, "fresh/client.ts", "src/client.ts"),
      client: "src/client.ts",
      target: "two",
    },
    {
      name: "the other source below src/ is deleted",
      change: (root) => fsp.rm(path.join(root, "src/keep.ts")),
      client: "src/client.ts",
      target: "two",
    },
    { name: "nothing changes", change: async () => undefined, client: "src/client.ts", target: "two" },
  ];

  it("keeps the same config inputs and answers as a cold build at every step", async () => {
    const root = await roots.create("cg-config-steps-");
    await writeFiles(root, FILES);
    for (const step of STEPS) {
      await step.change(root);
      const index = await buildProjectIndexIncremental(root, OPTIONS);
      await expectAliasAnswers(root, await snapshotOf(root, index), step.target, {
        client: step.client,
        label: step.name,
      });
      await expectReadSet(root, index, step.name);
    }
  });
});

it("takes the edges between package manifests from the snapshot in an update of PHP files alone", async () => {
    useTypeScriptEngine("resolver reads");
  const root = await roots.create("cg-config-package-edges-");
  await writeFiles(root, {
    "src/first.php": "<?php\nfunction first() {}\n",
    "packages/base/package.json": json({ name: "base" }),
    "packages/user/package.json": json({ name: "user", dependencies: { base: "*" } }),
  });
  await buildProjectIndexIncremental(root, OPTIONS);
  await writeFiles(root, { "src/second.php": "<?php\nfunction second() {}\n" });
  const manifests = vi.spyOn(buildCache, "collectWorkspaceManifestDependencyEdges");
  try {
    const updated = await buildProjectIndexIncremental(root, OPTIONS);
    expect(manifests).not.toHaveBeenCalled();
    const cold = await buildProjectIndex(root, { ...SETTINGS, cache: "off" });
    expect(updated.graph.edges).toHaveLength(1);
    expect(edges(updated, root)).toEqual(edges(cold, root));
  } finally {
    manifests.mockRestore();
  }
});

describe("an update that adds or deletes the last source below a config", () => {
  const FILES: Record<string, string> = {
    ...ALIAS_SOURCES,
    "tsconfig.json": json({ extends: "./configs/root.json" }),
    "configs/root.json": aliasConfig("..", "one"),
    "src/tsconfig.json": json({ extends: "./settings/base.json" }),
    "src/settings/base.json": aliasConfig("../..", "one"),
  };

  it("reopens the snapshot without extracting its modules after first-source adds and last-source deletes", async () => {
    const root = await roots.create("cg-config-last-source-");
    await writeFiles(root, FILES);
    const update = async (label: string, target: AliasTarget, client: string | null): Promise<BuildReport> => {
      const report: BuildReport = { timings: {} };
      const index = await buildProjectIndexIncremental(root, { ...OPTIONS, report });
      const memory = await buildProjectIndexIncremental(root, { ...SETTINGS, cache: "memory" });
      const expected = edges(await buildProjectIndex(root, { ...SETTINGS, cache: "off" }), root);
      expect(edges(index, root), label).toEqual(expected);
      expect(edges(memory, root), label).toEqual(expected);
      await expectAliasAnswers(root, await snapshotOf(root, index), target, { client, label });
      await expectReadSet(root, index, label);
      return report;
    };
    const expectReused = async (label: string, target: AliasTarget, client: string | null): Promise<void> => {
      buildCache.closeDiskCacheDatabase(root, OPTIONS);
      buildCache.clearMemoryCache();
      const report = await update(label, target, client);
      expect.soft(report.manifest?.reused, label).toBe(true);
      expect.soft(report.files?.parsed ?? 0, label).toBe(0);
      expect.soft(report.files?.cached, label).toBe(report.files?.total);
      expect.soft(report.timings.steps?.some((step) => step.name === "snapshot-write") ?? false, label).toBe(false);
    };

    await update("first build", "none", null);
    await writeFiles(root, { "src/client.ts": ALIAS_CLIENT });
    expect((await update("client added", "one", "src/client.ts")).files?.parsed).toBe(1);
    await expectReused("reopen after the add", "one", "src/client.ts");

    // A later edit must still recognize modules not extracted in the membership update.
    await writeFiles(root, { "other/client.ts": `${ALIAS_SOURCES["other/client.ts"]}// implementation-only edit\n` });
    expect((await update("unrelated source edited", "one", "src/client.ts")).files?.parsed).toBe(1);
    await expectReused("reopen after the unrelated edit", "one", "src/client.ts");

    await writeFiles(root, { "src/settings/base.json": aliasConfig("../..", "two") });
    const remapped = await update("config edited", "two", "src/client.ts");
    expect(remapped.manifest?.reason).toBe("resolverEnvironmentChanged");
    await fsp.rm(path.join(root, "src/client.ts"));
    expect((await update("client deleted", "none", null)).files?.parsed).toBe(0);
    await expectReused("reopen after the delete", "none", null);

    await writeFiles(root, { "src/client.ts": ALIAS_CLIENT });
    expect((await update("client restored", "two", "src/client.ts")).files?.parsed).toBe(1);
    await expectReused("reopen after the restore", "two", "src/client.ts");
  });
});
