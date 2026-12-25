import fsp, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSession, type AgentFreshnessPolicy } from "../src/agent/session.js";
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
import { useTypeScriptEngine } from "./helpers/engine.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { edges, moveFile, snapshotOf, writeFiles } from "./helpers/warm-builds.js";

// What an index build does with the TypeScript configs it resolves through costs file system calls on every update of
// every project, so the calls are pinned as well as the answers: a build that no session follows reads each config as
// it always did, and an update that adds a source reads only what the added source reaches.

const roots = createTempRootRegistry();

afterEach(async () => {
  vi.restoreAllMocks();
  await roots.cleanup();
});

const SETTINGS = { threads: 1, logLevel: "silent" } as const;
const OPTIONS = { ...SETTINGS, cache: "disk" } as const;

describe("the config reads of an index build", () => {
  const FILES: Record<string, string> = {
    "package.json": json({ name: "config-reads", type: "module" }),
    "tsconfig.json": json({ extends: "./configs/base.json" }),
    "configs/base.json": json({ compilerOptions: { baseUrl: "..", paths: { "@lib/*": ["lib/*"] } } }),
    "lib/math.ts": "export const one = 1;\n",
    "src/a.ts": 'import { one } from "@lib/math";\nexport const a = one;\n',
  };
  const CONFIGS = ["configs/base.json", "tsconfig.json"];
  const EDITED_SOURCE = { "src/a.ts": 'import { one } from "@lib/math";\nexport const a = one + 1;\n' };

  type ConfigCalls = { read: string[]; opened: string[]; statted: string[] };

  /**
   * The calls `run` makes on the project's configs: whole-file reads, handles opened on them, and the metadata taken
   * from those handles.
   */
  async function configCalls(root: string, run: () => Promise<unknown>): Promise<ConfigCalls> {
    const isConfig = (file: string): boolean =>
      CONFIGS.some((config) => file.replaceAll("\\", "/").endsWith(`/${config}`));
    const local = (file: string): string => path.relative(root, file).replaceAll("\\", "/");
    const probe = await fsp.open(fileURLToPath(import.meta.url), "r");
    const handles: Pick<FileHandle, "stat"> = Object.getPrototypeOf(probe);
    await probe.close();
    const readFile = vi.spyOn(fsp, "readFile");
    const open = vi.spyOn(fsp, "open");
    const stat = vi.spyOn(handles, "stat");
    try {
      await run();
      const opened = new Map<unknown, string>();
      for (const [index, [file]] of open.mock.calls.entries()) {
        const result = open.mock.results[index];
        if (result?.type === "return") opened.set(await result.value, String(file));
      }
      const statted = stat.mock.contexts.flatMap((handle) => {
        const file = opened.get(handle);
        return file === undefined ? [] : [file];
      });
      const configsOf = (files: readonly string[]): string[] => files.filter(isConfig).map(local).sort();
      return {
        read: configsOf(readFile.mock.calls.map(([file]) => String(file))),
        opened: configsOf(open.mock.calls.map(([file]) => String(file))),
        statted: configsOf(statted),
      };
    } finally {
      readFile.mockRestore();
      open.mockRestore();
      stat.mockRestore();
    }
  }

  const PLAIN_BUILDS: ReadonlyArray<{
    name: string;
    seeded: boolean;
    edit: Record<string, string>;
    build: (root: string) => Promise<ProjectIndex>;
  }> = [
    { name: "a cold build", seeded: false, edit: {}, build: (root) => buildProjectIndex(root, OPTIONS) },
    {
      name: "an update that changes nothing",
      seeded: true,
      edit: {},
      build: (root) => buildProjectIndexIncremental(root, OPTIONS),
    },
    {
      name: "an update after a source edit",
      seeded: true,
      edit: EDITED_SOURCE,
      build: (root) => buildProjectIndexIncremental(root, OPTIONS),
    },
  ];

  it.each(PLAIN_BUILDS)("reads each config as a whole file, and opens no handle, in $name", async (plain) => {
    useTypeScriptEngine("resolver reads");
    const root = await roots.create("cg-config-reads-plain-");
    await writeFiles(root, FILES);
    if (plain.seeded) await buildProjectIndexIncremental(root, OPTIONS);
    await writeFiles(root, plain.edit);

    const calls = await configCalls(root, () => plain.build(root));

    expect(new Set(calls.read)).toEqual(new Set(CONFIGS));
    expect(calls.opened).toEqual([]);
    expect(calls.statted).toEqual([]);
  });

  it.each(["auto", "check"] as const)(
    "takes each config's metadata from the handle that reads it for a %s session, in a first load and in an update",
    async (policy: AgentFreshnessPolicy) => {
      const root = await roots.create("cg-config-reads-session-");
      await writeFiles(root, FILES);
      const session = createAgentSession({ root, buildOptions: OPTIONS, freshness: { policy } });
      try {
        const first = await configCalls(root, () => session.loadProject());
        expect(first.statted).toEqual(CONFIGS);
        expect(first.opened).toEqual(CONFIGS);

        session.invalidate();
        await writeFiles(root, EDITED_SOURCE);
        const update = await configCalls(root, () => session.loadProject());
        expect(update.statted).toEqual(CONFIGS);
      } finally {
        session.invalidate();
      }
    },
  );

  it("takes no config metadata for a session that records no baseline", async () => {
    useTypeScriptEngine("resolver reads");
    const root = await roots.create("cg-config-reads-manual-");
    await writeFiles(root, FILES);
    const session = createAgentSession({ root, buildOptions: OPTIONS, freshness: { policy: "manual" } });
    try {
      const calls = await configCalls(root, () => session.loadProject());
      expect(new Set(calls.read)).toEqual(new Set(CONFIGS));
      expect(calls.opened).toEqual([]);
      expect(calls.statted).toEqual([]);
    } finally {
      session.invalidate();
    }
  });

  it("reads a config again, with its metadata, when an earlier load of it took none", async () => {
    const root = await roots.create("cg-config-reads-loaded-");
    await writeFiles(root, FILES);
    const source = path.join(root, "src", "a.ts");
    clearResolutionCaches();

    const plain = await tsconfig.loadTsconfigResolutionFor(source, root);
    expect(plain.files.readFiles).toHaveLength(CONFIGS.length);
    expect(plain.files.readSignatures).toEqual([]);

    const signed = await tsconfig.loadTsconfigResolutionFor(source, root, undefined, true);
    expect(signed.files.readFiles).toEqual(plain.files.readFiles);
    expect(signed.files.readSignatures).toHaveLength(CONFIGS.length);
    for (const signature of signed.files.readSignatures) expect(signature.size).toBeGreaterThan(0);

    // A load that wants no metadata is served the entry that has it.
    expect(await tsconfig.loadTsconfigResolutionFor(source, root)).toEqual(signed);
  });
});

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

  const SIGNATURES = [false, true] as const;
  const FOLD_CASES = CASES.flatMap((fold) =>
    SIGNATURES.map((signatures) => ({
      ...fold,
      name: `${fold.name} (${signatures ? "with" : "without"} metadata)`,
      signatures,
    })),
  );

  it.each(FOLD_CASES)("equal what a build over every file records: $name", async (fold) => {
    const root = await roots.create("cg-config-fold-");
    await writeFiles(root, fold.files);
    const options = { recordConfigSignatures: fold.signatures };
    const absolute = (names: readonly string[]): string[] => names.map((name) => path.join(root, name));

    clearResolutionCaches();
    const environment = await readResolverEnvironment(root, absolute(fold.known), options, undefined);
    const before = environment.configInputs?.signature;
    await updateResolverConfigScope(environment, root, absolute(fold.added), new Set(), options);

    clearResolutionCaches();
    const whole = await readResolverEnvironment(root, absolute([...fold.known, ...fold.added]), options, undefined);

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
    "resolves the directories it started from and the added one, and keeps the package manifest edges, below $name in $size directories",
    async ({ size, added, configs }) => {
      useTypeScriptEngine("resolver reads");
      const root = await roots.create("cg-config-added-source-");
      await writeFiles(root, projectFiles(size));
      await buildProjectIndexIncremental(root, OPTIONS);
      await writeFiles(root, { [added]: "export const addition = 1;\n" });

      const loads = vi.spyOn(tsconfig, "loadTsconfigResolutionFor");
      const manifests = vi.spyOn(buildCache, "collectWorkspaceManifestDependencyEdges");
      let updated: ProjectIndex;
      let loadCount: number;
      let manifestCollections: number;
      try {
        updated = await buildProjectIndexIncremental(root, OPTIONS);
        loadCount = loads.mock.calls.length;
        manifestCollections = manifests.mock.calls.length;
      } finally {
        loads.mockRestore();
        manifests.mockRestore();
      }

      // One look at the config of each directory it began from, and one at the directory of the added file.
      expect.soft(loadCount).toBe(size + 1);
      // The previous snapshot still holds the edges between package manifests: none of them is read again.
      expect.soft(manifestCollections).toBe(0);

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

describe("an update that adds or deletes the last source below a config", () => {
  const FILES: Record<string, string> = {
    ...ALIAS_SOURCES,
    "tsconfig.json": json({ extends: "./configs/root.json" }),
    "configs/root.json": aliasConfig("..", "one"),
    "src/tsconfig.json": json({ extends: "./settings/base.json" }),
    "src/settings/base.json": aliasConfig("../..", "one"),
  };

  it("reopens the snapshot without extracting its modules after first-source adds and last-source deletes", async () => {
    useTypeScriptEngine("resolver reads");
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
