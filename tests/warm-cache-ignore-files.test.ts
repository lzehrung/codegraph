import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSession, type AgentFreshnessPolicy, type AgentProjectSnapshot } from "../src/agent/session.js";
import { clearMemoryCache, computeConfigHash, configHashChanged } from "../src/indexer/build-cache.js";
import { buildProjectIndexIncremental } from "../src/indexer/build-index.js";
import { resolveIncrementalFilePlan, type IncrementalFilePlan } from "../src/indexer/incremental-plan.js";
import type { BuildOptions } from "../src/indexer/types.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import * as projectFilesModule from "../src/util/project-files.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";
import { gitCommandsOf } from "./helpers/git-trace.js";
import { MAPPED_EDITS, MAPPED_EXTENSIONS, writeMappedFile } from "./helpers/mapped-file-edits.js";
import {
  WARM_BUILDS,
  coldSnapshot,
  definitionLocation,
  edges,
  probeAnswers,
  referenceSummary,
  snapshotOf,
  warmMatchingCold,
  writeFiles,
  type CheckedBuild,
  type ProbedAnswers,
  type ProbeSites,
  type Site,
  type WarmBuild,
} from "./helpers/warm-builds.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  vi.restoreAllMocks();
  await roots.cleanup();
});

const SETTINGS = { threads: 1, logLevel: "silent" } as const;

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

type Discovery = "git tracked" | "git untracked" | "no git";

/** A project whose files are committed, listed by Git as untracked, or in no repository at all. */
async function createProject(files: Record<string, string>, discovery: Discovery): Promise<string> {
  const root = await roots.create("cg-ignore-warm-");
  await writeFiles(root, files);
  if (discovery === "no git") return root;
  runGit(root, ["init", "-q"]);
  if (discovery === "git tracked") {
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-qm", "seed"]);
  }
  return root;
}

type Fixture = {
  language: string;
  files: Record<string, string>;
  /** The importer's use of a declaration in `target`, and what go-to-definition answers while `target` is listed. */
  site: Site;
  declaration: string;
  /** Where references are requested from: the declaration itself. */
  declarationSite: Site;
  /** The file that the ignore rules hide. */
  target: string;
  /** An ignore file beside the project files, with the one rule that hides `target`. */
  nested: { file: string; rule: string };
  /** Whether the run also hides the file through a negated rule and Git's exclude file, which no language decides. */
  everyIgnoreSource: boolean;
  /** Which warm builds run for each way of listing the project. */
  runs: ReadonlyArray<{ discovery: Discovery; builds: readonly WarmBuild[] }>;
};

/** The other languages hide the same way, so each runs the builds that reach its project facts differently. */
const LANGUAGE_RUNS: Fixture["runs"] = [
  { discovery: "git tracked", builds: [MEMORY_UPDATE, MEMORY_FULL, DISK_UPDATE, SESSION_UPDATE] },
  { discovery: "no git", builds: [DISK_UPDATE] },
];

const FIXTURES: readonly Fixture[] = [
  {
    language: "C#",
    files: {
      "App/App.csproj": "<Project />\n",
      "App/Program.cs": "using Inner.Types;\nnamespace App;\npublic class Program { public Gadget G; }\n",
      "App/Sub/Types/Gadget.cs": "namespace Inner.Types;\npublic class Gadget {}\n",
    },
    site: { file: "App/Program.cs", line: 3, token: "Gadget" },
    declaration: "App/Sub/Types/Gadget.cs:2",
    declarationSite: { file: "App/Sub/Types/Gadget.cs", line: 2, token: "Gadget" },
    target: "App/Sub/Types/Gadget.cs",
    nested: { file: "App/Sub/.gitignore", rule: "Types/" },
    everyIgnoreSource: true,
    runs: [
      { discovery: "git tracked", builds: EVERY_BUILD },
      { discovery: "git untracked", builds: [DISK_UPDATE, SESSION_UPDATE] },
      { discovery: "no git", builds: [MEMORY_UPDATE, DISK_FULL] },
    ],
  },
  {
    language: "Java",
    files: {
      "mod-a/pom.xml": "<project/>\n",
      "mod-a/src/main/java/com/acme/a/Alpha.java": "package com.acme.a;\npublic class Alpha {}\n",
      "mod-a/src/main/java/com/acme/a/Use.java":
        "package com.acme.a;\nimport com.acme.a.*;\npublic class Use { Alpha a; }\n",
    },
    site: { file: "mod-a/src/main/java/com/acme/a/Use.java", line: 3, token: "Alpha" },
    declaration: "mod-a/src/main/java/com/acme/a/Alpha.java:2",
    declarationSite: { file: "mod-a/src/main/java/com/acme/a/Alpha.java", line: 2, token: "Alpha" },
    target: "mod-a/src/main/java/com/acme/a/Alpha.java",
    nested: { file: "mod-a/.gitignore", rule: "src/main/java/com/acme/a/Alpha.java" },
    everyIgnoreSource: false,
    runs: LANGUAGE_RUNS,
  },
  {
    language: "Kotlin",
    files: {
      "app/src/Main.kt": "package demo\nimport demo.util.Helper\nfun main() { Helper().run() }\n",
      "app/src/util/Helper.kt": "package demo.util\nclass Helper { fun run() {} }\n",
    },
    site: { file: "app/src/Main.kt", line: 3, token: "Helper" },
    declaration: "app/src/util/Helper.kt:2",
    declarationSite: { file: "app/src/util/Helper.kt", line: 2, token: "Helper" },
    target: "app/src/util/Helper.kt",
    nested: { file: "app/.gitignore", rule: "src/util/" },
    everyIgnoreSource: false,
    runs: LANGUAGE_RUNS,
  },
  {
    language: "C++",
    files: {
      "src/geometry.cppm": "export module geometry;\nexport int area();\n",
      "src/main.cpp": "import geometry;\nint main() { return area(); }\n",
    },
    site: { file: "src/main.cpp", line: 2, token: "area" },
    declaration: "src/geometry.cppm:2",
    declarationSite: { file: "src/geometry.cppm", line: 2, token: "area" },
    target: "src/geometry.cppm",
    nested: { file: "src/.gitignore", rule: "geometry.cppm" },
    everyIgnoreSource: false,
    runs: LANGUAGE_RUNS,
  },
];

/** The file at `site` is the importer; the target is listed exactly when the build indexed it. */
async function expectListed(checked: CheckedBuild, root: string, fixture: Fixture, listed: boolean): Promise<void> {
  const indexed = checked.index.byFile.has(fileIdentityKey(path.join(root, fixture.target)));
  expect(indexed, `${fixture.target} is indexed`).toBe(listed);
  const definition = await definitionLocation(checked, root, fixture.site);
  expect(definition, `go-to-definition at ${fixture.site.file}`).toBe(listed ? fixture.declaration : undefined);
  const references = await referenceSummary(checked, root, fixture.declarationSite);
  expect(references?.files.includes(fixture.site.file) ?? false, "the importer references the declaration").toBe(
    listed,
  );
}

describe("warm builds drop a file that an ignore rule hides like a cold build", () => {
  for (const fixture of FIXTURES) {
    describe(fixture.language, () => {
      const basename = path.posix.basename(fixture.target);
      for (const { discovery, builds } of fixture.runs) {
        it.each(builds)(
          `re-resolves the importers as ignore files hide and reveal the file, ${discovery} ($name)`,
          async (warm) => {
            const root = await createProject(fixture.files, discovery);
            const check = async (listed: boolean): Promise<void> => {
              await expectListed(await warmMatchingCold(warm, root), root, fixture, listed);
            };
            await check(true);

            // An ignore file beside the files.
            await writeFiles(root, { [fixture.nested.file]: `${fixture.nested.rule}\n` });
            await check(false);
            await fsp.rm(path.join(root, fixture.nested.file));
            await check(true);

            // An ignore file at the root.
            await writeFiles(root, { ".gitignore": `${fixture.target}\n` });
            await check(false);
            if (fixture.everyIgnoreSource) {
              // A rule that makes the file visible again, then the file hidden once more.
              await writeFiles(root, { ".gitignore": `${basename}\n!${fixture.target}\n` });
              await check(true);
              await writeFiles(root, { ".gitignore": `${fixture.target}\n` });
              await check(false);
            }
            await fsp.rm(path.join(root, ".gitignore"));
            await check(true);

            if (!fixture.everyIgnoreSource || discovery === "no git") return;
            // Git's own exclude file hides it as well.
            await writeFiles(root, { ".git/info/exclude": `${basename}\n` });
            await check(false);
            await writeFiles(root, { ".git/info/exclude": "" });
            await check(true);
          },
        );
      }
    });
  }

  it.each(EVERY_BUILD)(
    "keeps the importers of a file an untracked directory hides inside itself ($name)",
    async (warm) => {
      const fixture = FIXTURES[0]!;
      const root = await createProject(fixture.files, "git tracked");
      const scratch = "App/scratch/Gadget.cs";
      await writeFiles(root, {
        "App/Sub/Types/Gadget.cs": "namespace Elsewhere;\npublic class Gadget {}\n",
        [scratch]: "namespace Inner.Types;\npublic class Gadget {}\n",
      });
      const check = async (listed: boolean): Promise<void> => {
        const checked = await warmMatchingCold(warm, root);
        expect(checked.index.byFile.has(fileIdentityKey(path.join(root, scratch)))).toBe(listed);
        const definition = await definitionLocation(checked, root, fixture.site);
        expect(definition).toBe(listed ? `${scratch}:2` : undefined);
      };
      await check(true);

      // The ignore file sits in a directory Git lists only as untracked, and hides every file of it, itself included:
      // no remaining candidate has it on its path, so nothing but the missing file names the change.
      await writeFiles(root, { "App/scratch/.gitignore": "*\n" });
      await check(false);
      await fsp.rm(path.join(root, "App/scratch/.gitignore"));
      await check(true);
    },
  );
});

describe("the incremental plan lists the whole project once an ignore rule changes", () => {
  const options: BuildOptions = { ...SETTINGS, cache: "disk" };

  async function indexedProject(discovery: Discovery = "git tracked"): Promise<string> {
    const root = await createProject(FIXTURES[0]!.files, discovery);
    await buildProjectIndexIncremental(root, options);
    return root;
  }

  it("keeps planning from the manifest and Git while no ignore file changed", async () => {
    const root = await indexedProject();
    await writeFiles(root, { "App/Program.cs": "using Inner.Types;\nnamespace App;\npublic class Program { }\n" });
    const scanSpy = vi.spyOn(projectFilesModule, "listProjectFiles");

    const plan = await resolveIncrementalFilePlan(root, options);

    expect(plan?.files.map((file) => path.basename(file)).sort()).toEqual(["App.csproj", "Gadget.cs", "Program.cs"]);
    expect(scanSpy).not.toHaveBeenCalled();
  });

  /** A session hashes the configuration before it plans, and the plan then compares that hash with the manifest's. */
  async function planAfterHashing(root: string): Promise<IncrementalFilePlan | null> {
    const context = projectFilesModule.createProjectDiscoveryContext(root);
    await computeConfigHash(root, undefined, context);
    return await resolveIncrementalFilePlan(root, options, context);
  }

  it.each([
    { source: "an ignore file beside the files", file: "App/Sub/.gitignore", text: "Types/\n" },
    { source: "an ignore file at the root", file: ".gitignore", text: "App/Sub/Types/\n" },
    { source: "Git's exclude file", file: ".git/info/exclude", text: "Gadget.cs\n" },
    { source: "an ignore file that hides nothing", file: ".gitignore", text: "unrelated/\n" },
  ])("needs a full listing after $source changes", async ({ file, text }) => {
    const root = await indexedProject();
    await writeFiles(root, { [file]: text });

    expect(await planAfterHashing(root)).toBeNull();
  });

  it("keeps planning from the manifest and Git when the hash it compares has not changed", async () => {
    const root = await indexedProject();

    expect((await planAfterHashing(root))?.files.map((file) => path.basename(file)).sort()).toEqual([
      "App.csproj",
      "Gadget.cs",
      "Program.cs",
    ]);
  });

  it("needs a full listing once an untracked directory hides what it holds from inside", async () => {
    const root = await indexedProject();
    await writeFiles(root, { "App/scratch/Gadget.cs": "namespace Inner.Types;\npublic class Gadget {}\n" });
    await buildProjectIndexIncremental(root, options);
    const scratchPlan = await resolveIncrementalFilePlan(root, options);
    expect(scratchPlan?.files.some((file) => file.endsWith("scratch/Gadget.cs"))).toBe(true);

    await writeFiles(root, { "App/scratch/.gitignore": "*\n" });

    expect(await resolveIncrementalFilePlan(root, options)).toBeNull();
  });
});

describe("an update that lists Git's candidates", () => {
  it("shares the listing with the configuration hash, so it lists them once either way", async () => {
    const listings: number[] = [];
    for (const untracked of [false, true]) {
      const root = await createProject({ "tracked.ts": "export const tracked = 1;\n" }, "git tracked");
      if (untracked) await writeFiles(root, { "untracked.ts": "export const untracked = 1;\n" });
      await buildProjectIndexIncremental(root, { ...SETTINGS, cache: "disk" });
      await writeFiles(root, { "tracked.ts": "export const tracked = 2;\n" });

      const commands = await gitCommandsOf(
        () => buildProjectIndexIncremental(root, { ...SETTINGS, cache: "disk" }),
        "--others",
      );
      listings.push(commands.length);
    }

    expect(listings).toEqual([1, 1]);
  });
});

describe("configHashChanged", () => {
  it("counts a missing, unreadable, or different configuration as changed", () => {
    expect(configHashChanged({ configHash: "a" }, { hash: "a" })).toBe(false);
    expect(configHashChanged({ configHash: "a" }, { hash: "b" })).toBe(true);
    expect(configHashChanged({ configHash: "a" }, { hash: "a", error: "unreadable" })).toBe(true);
    expect(configHashChanged({}, { hash: "a" })).toBe(true);
    expect(configHashChanged(null, { hash: "a" })).toBe(true);
  });
});

type HiddenFileProbe = ProbeSites & {
  language: string;
  files: Record<string, string>;
  /** The directory that an ignore file hides: it holds a caller or a declaration, and the files that stay hold the rest. */
  hidden: string;
  discovery: Discovery;
  /** How each check loads the project: an agent session with this freshness policy, or an incremental build alone. */
  policy: AgentFreshnessPolicy | "direct update";
  /** Build options beyond the disk cache: an extension the configuration maps to a language, or a strict cache. */
  options?: Pick<BuildOptions, "cacheStrict" | "languageExtensions">;
  /** The answers while `hidden` is listed, and while it is not. */
  listedAnswers: ProbedAnswers;
  hiddenAnswers: ProbedAnswers;
};

/** The project as a later process loads it: a new session or build over the disk cache and no memory cache. */
async function reopen(root: string, probe: Pick<HiddenFileProbe, "policy" | "options">): Promise<AgentProjectSnapshot> {
  clearMemoryCache();
  const buildOptions = { ...SETTINGS, cache: "disk", ...probe.options } as const;
  if (probe.policy === "direct update") {
    return await snapshotOf(root, await buildProjectIndexIncremental(root, buildOptions));
  }
  return await createAgentSession({ root, buildOptions, freshness: { policy: probe.policy } }).loadProject();
}

describe("a file that an ignore rule hides takes its callers' answers with it", () => {
  const TS_FILES = {
    "api.ts": "export function area(): number { return 1; }\n",
    "dynamic/caller.ts": 'import { area } from "../api";\nexport function probe() { return area() + area(); }\n',
    "decoy.ts": "export function area(): number { return 2; }\n",
    "neighbor.ts": 'import { area } from "./decoy";\nexport function neighbor() { return area(); }\n',
    "stable.ts": 'import { area } from "./api";\nexport function stable() { return area(); }\n',
  };
  const DECOY_REFERENCES = { coverage: "complete", sites: ["decoy.ts:1:17", "neighbor.ts:1:10", "neighbor.ts:2:37"] };
  const STABLE_CALLS = [
    "neighbor.ts:neighbor -> decoy.ts:area @neighbor.ts:2:37",
    "stable.ts:stable -> api.ts:area @stable.ts:2:35",
  ];
  const TS_PROBE = {
    language: "TypeScript",
    files: TS_FILES,
    hidden: "dynamic",
    uses: [
      { file: "dynamic/caller.ts", line: 2, token: "area" },
      { file: "stable.ts", line: 2, token: "area" },
      { file: "neighbor.ts", line: 2, token: "area" },
    ],
    declarations: [
      { file: "api.ts", line: 1, token: "area" },
      { file: "decoy.ts", line: 1, token: "area" },
    ],
    rename: true,
    listedAnswers: {
      gotos: ["api.ts:1:17", "api.ts:1:17", "decoy.ts:1:17"],
      references: [
        {
          coverage: "complete",
          sites: [
            "api.ts:1:17",
            "dynamic/caller.ts:1:10",
            "dynamic/caller.ts:2:34",
            "dynamic/caller.ts:2:43",
            "stable.ts:1:10",
            "stable.ts:2:35",
          ],
        },
        DECOY_REFERENCES,
      ],
      calls: [
        "dynamic/caller.ts:probe -> api.ts:area @dynamic/caller.ts:2:34",
        "dynamic/caller.ts:probe -> api.ts:area @dynamic/caller.ts:2:43",
        ...STABLE_CALLS,
      ],
      renames: [
        {
          safe: true,
          sites: [
            "api.ts:1:17",
            "dynamic/caller.ts:1:10",
            "dynamic/caller.ts:2:34",
            "dynamic/caller.ts:2:43",
            "stable.ts:1:10",
            "stable.ts:2:35",
          ],
        },
        { safe: true, sites: ["decoy.ts:1:17", "neighbor.ts:1:10", "neighbor.ts:2:37"] },
      ],
    },
    hiddenAnswers: {
      gotos: ["not_found", "api.ts:1:17", "decoy.ts:1:17"],
      references: [
        { coverage: "complete", sites: ["api.ts:1:17", "stable.ts:1:10", "stable.ts:2:35"] },
        DECOY_REFERENCES,
      ],
      calls: STABLE_CALLS,
      renames: [
        { safe: true, sites: ["api.ts:1:17", "stable.ts:1:10", "stable.ts:2:35"] },
        { safe: true, sites: ["decoy.ts:1:17", "neighbor.ts:1:10", "neighbor.ts:2:37"] },
      ],
    },
  } satisfies Omit<HiddenFileProbe, "discovery" | "policy">;

  /** The answers of the reopened project, which equal a cold build's and `expected`. */
  async function expectAnswers(root: string, probe: HiddenFileProbe, expected: ProbedAnswers): Promise<void> {
    const warm = await probeAnswers(root, await reopen(root, probe), probe);
    const cold = await probeAnswers(root, await coldSnapshot(root, probe.options), probe);
    expect(warm).toEqual(cold);
    expect(warm).toEqual(expected);
  }

  /** Hiding and revealing the directory, each time from the disk state the last build left and nothing else. */
  async function expectAnswersFollowTheDirectory(probe: HiddenFileProbe): Promise<void> {
    const root = await createProject(probe.files, probe.discovery);
    const ignoreFile = path.join(root, probe.hidden, ".gitignore");

    await expectAnswers(root, probe, probe.listedAnswers);
    await writeFiles(root, { [path.relative(root, ignoreFile)]: "*\n" });
    await expectAnswers(root, probe, probe.hiddenAnswers);
    await fsp.rm(ignoreFile);
    await expectAnswers(root, probe, probe.listedAnswers);
  }

  it.each([
    { discovery: "git untracked", policy: "check" },
    { discovery: "git tracked", policy: "check" },
    { discovery: "git untracked", policy: "manual" },
  ] as const)(
    "drops a hidden caller's references, call edges and rename edits, and restores them ($discovery, $policy)",
    async ({ discovery, policy }) => {
      await expectAnswersFollowTheDirectory({ ...TS_PROBE, discovery, policy });
    },
  );

  const SHAPES_SITES = ["dynamic/shapes.cppm:2:12", "main.cpp:2:22", "main.cpp:2:31"];
  const OTHER_MODULE_SITES = ["neighbor.cpp:2:25", "other.cppm:2:12"];
  const OTHER_MODULE_REFERENCES = { coverage: "complete", sites: OTHER_MODULE_SITES };
  const OTHER_MODULE_CALL = "neighbor.cpp:neighbor -> other.cppm:area @neighbor.cpp:2:25";
  const CPP_PROBE = {
    language: "C++",
    files: {
      "dynamic/shapes.cppm": "export module shapes;\nexport int area() { return 1; }\n",
      "main.cpp": "import shapes;\nint probe() { return area() + area(); }\n",
      "other.cppm": "export module other;\nexport int area() { return 2; }\n",
      "neighbor.cpp": "import other;\nint neighbor() { return area(); }\n",
    },
    hidden: "dynamic",
    uses: [
      { file: "main.cpp", line: 2, token: "area" },
      { file: "neighbor.cpp", line: 2, token: "area" },
    ],
    declarations: [
      { file: "dynamic/shapes.cppm", line: 2, token: "area" },
      { file: "other.cppm", line: 2, token: "area" },
    ],
    rename: true,
    listedAnswers: {
      gotos: ["dynamic/shapes.cppm:2:12", "other.cppm:2:12"],
      references: [{ coverage: "complete", sites: SHAPES_SITES }, OTHER_MODULE_REFERENCES],
      calls: [
        "main.cpp:probe -> dynamic/shapes.cppm:area @main.cpp:2:22",
        "main.cpp:probe -> dynamic/shapes.cppm:area @main.cpp:2:31",
        OTHER_MODULE_CALL,
      ],
      renames: [
        { safe: false, sites: SHAPES_SITES },
        { safe: false, sites: OTHER_MODULE_SITES },
      ],
    },
    // The hidden module's call is unbound; the other module keeps its own sites but doubts the unbound call.
    hiddenAnswers: {
      gotos: ["not_found", "other.cppm:2:12"],
      references: [
        "not_found",
        { coverage: "partial", sites: OTHER_MODULE_SITES, unaccountedOccurrence: "main.cpp:2:22" },
      ],
      calls: [OTHER_MODULE_CALL],
      renames: ["not_found", { safe: false, sites: OTHER_MODULE_SITES }],
    },
  } satisfies Omit<HiddenFileProbe, "discovery" | "policy">;

  it.each([
    { discovery: "git untracked", policy: "manual" },
    { discovery: "git tracked", policy: "check" },
    { discovery: "git untracked", policy: "direct update" },
    { discovery: "git tracked", policy: "direct update" },
  ] as const)(
    "drops the calls of an imported module that is hidden, without touching the same-named export of another ($discovery, $policy)",
    async ({ discovery, policy }) => {
      useTypeScriptEngine("a C or C++ list that needs no doubt");
      await expectAnswersFollowTheDirectory({ ...CPP_PROBE, discovery, policy });
    },
  );

  // A strict cache lists the project in full on every build instead of reading the manifest, and still has to drop the
  // module that a rule hides and restore it.
  it.each([
    { discovery: "git untracked", policy: "direct update" },
    { discovery: "git tracked", policy: "direct update" },
  ] as const)(
    "drops the calls of a hidden imported module and restores them with a strict cache ($discovery, $policy)",
    async ({ discovery, policy }) => {
      useTypeScriptEngine("a C or C++ list that needs no doubt");
      await expectAnswersFollowTheDirectory({ ...CPP_PROBE, discovery, policy, options: { cacheStrict: true } });
    },
  );

  /** Two same-named declarations in different packages or namespaces: a caller of the first lives in the hidden directory. */
  const JAVA_PROBE = {
    language: "Java",
    files: {
      "src/api/Shape.java": "package api;\npublic class Shape { public static int area() { return 1; } }\n",
      "src/alt/Shape.java": "package alt;\npublic class Shape { public static int area() { return 2; } }\n",
      "src/app/Use.java":
        "package app;\nimport api.Shape;\npublic class Use { public int probe() { return Shape.area() + Shape.area(); } }\n",
      "src/app/Neighbor.java":
        "package app;\nimport alt.Shape;\npublic class Neighbor { public int probe() { return Shape.area(); } }\n",
    },
    hidden: "src/api",
    uses: [
      { file: "src/app/Use.java", line: 3, token: "area" },
      { file: "src/app/Use.java", line: 3, token: "area", occurrence: 2 },
      { file: "src/app/Neighbor.java", line: 3, token: "area" },
    ],
    declarations: [
      { file: "src/api/Shape.java", line: 2, token: "area" },
      { file: "src/alt/Shape.java", line: 2, token: "area" },
    ],
    rename: true,
    listedAnswers: {
      gotos: ["src/api/Shape.java:2:40", "src/api/Shape.java:2:40", "src/alt/Shape.java:2:40"],
      references: [
        { coverage: "complete", sites: ["src/api/Shape.java:2:40", "src/app/Use.java:3:54", "src/app/Use.java:3:69"] },
        { coverage: "complete", sites: ["src/alt/Shape.java:2:40", "src/app/Neighbor.java:3:59"] },
      ],
      calls: [
        "src/app/Neighbor.java:probe -> src/alt/Shape.java:area @src/app/Neighbor.java:3:59",
        "src/app/Use.java:probe -> src/api/Shape.java:area @src/app/Use.java:3:54",
        "src/app/Use.java:probe -> src/api/Shape.java:area @src/app/Use.java:3:69",
      ],
      renames: [
        { safe: true, sites: ["src/api/Shape.java:2:40", "src/app/Use.java:3:54", "src/app/Use.java:3:69"] },
        { safe: true, sites: ["src/alt/Shape.java:2:40", "src/app/Neighbor.java:3:59"] },
      ],
    },
    // The package the callers import is hidden, so their calls resolve to nothing and the decoy's coverage is partial.
    hiddenAnswers: {
      gotos: ["not_found", "not_found", "src/alt/Shape.java:2:40"],
      references: [
        "not_found",
        { coverage: "partial", sites: ["src/alt/Shape.java:2:40", "src/app/Neighbor.java:3:59"] },
      ],
      calls: ["src/app/Neighbor.java:probe -> src/alt/Shape.java:area @src/app/Neighbor.java:3:59"],
      renames: ["not_found", { safe: false, sites: ["src/alt/Shape.java:2:40", "src/app/Neighbor.java:3:59"] }],
    },
  } satisfies Omit<HiddenFileProbe, "discovery" | "policy">;

  const KOTLIN_PROBE = {
    language: "Kotlin",
    files: {
      "src/api/Shape.kt": "package api\nfun area(): Int = 1\n",
      "src/alt/Shape.kt": "package alt\nfun area(): Int = 2\n",
      "src/app/Use.kt": "package app\nimport api.area\nfun probe() = area() + area()\n",
      "src/app/Neighbor.kt": "package app\nimport alt.area\nfun neighbor() = area()\n",
    },
    hidden: "src/api",
    uses: [
      { file: "src/app/Use.kt", line: 3, token: "area" },
      { file: "src/app/Use.kt", line: 3, token: "area", occurrence: 2 },
      { file: "src/app/Neighbor.kt", line: 3, token: "area" },
    ],
    declarations: [
      { file: "src/api/Shape.kt", line: 2, token: "area" },
      { file: "src/alt/Shape.kt", line: 2, token: "area" },
    ],
    rename: true,
    listedAnswers: {
      gotos: ["src/api/Shape.kt:2:5", "src/api/Shape.kt:2:5", "src/alt/Shape.kt:2:5"],
      references: [
        {
          coverage: "complete",
          sites: ["src/api/Shape.kt:2:5", "src/app/Use.kt:2:12", "src/app/Use.kt:3:15", "src/app/Use.kt:3:24"],
        },
        {
          coverage: "complete",
          sites: ["src/alt/Shape.kt:2:5", "src/app/Neighbor.kt:2:12", "src/app/Neighbor.kt:3:18"],
        },
      ],
      calls: [
        "src/app/Neighbor.kt:neighbor -> src/alt/Shape.kt:area @src/app/Neighbor.kt:3:18",
        "src/app/Use.kt:probe -> src/api/Shape.kt:area @src/app/Use.kt:3:15",
        "src/app/Use.kt:probe -> src/api/Shape.kt:area @src/app/Use.kt:3:24",
      ],
      renames: [
        {
          safe: true,
          sites: ["src/api/Shape.kt:2:5", "src/app/Use.kt:2:12", "src/app/Use.kt:3:15", "src/app/Use.kt:3:24"],
        },
        { safe: true, sites: ["src/alt/Shape.kt:2:5", "src/app/Neighbor.kt:2:12", "src/app/Neighbor.kt:3:18"] },
      ],
    },
    // The import of the hidden package does not bind. It is a doubt, not a new site in the decoy's list.
    hiddenAnswers: {
      gotos: ["not_found", "not_found", "src/alt/Shape.kt:2:5"],
      references: [
        "not_found",
        {
          coverage: "partial",
          sites: ["src/alt/Shape.kt:2:5", "src/app/Neighbor.kt:2:12", "src/app/Neighbor.kt:3:18"],
          unaccountedOccurrence: "src/app/Use.kt:2:12",
        },
      ],
      calls: ["src/app/Neighbor.kt:neighbor -> src/alt/Shape.kt:area @src/app/Neighbor.kt:3:18"],
      renames: [
        "not_found",
        { safe: false, sites: ["src/alt/Shape.kt:2:5", "src/app/Neighbor.kt:2:12", "src/app/Neighbor.kt:3:18"] },
      ],
    },
  } satisfies Omit<HiddenFileProbe, "discovery" | "policy">;

  const CSHARP_PROBE = {
    language: "C#",
    files: {
      "App.csproj": "<Project />\n",
      "src/api/Shape.cs": "namespace AreaApi;\npublic static class Shape { public static int Area() { return 1; } }\n",
      "src/alt/Shape.cs": "namespace AreaAlt;\npublic static class Shape { public static int Area() { return 2; } }\n",
      "src/app/Use.cs":
        "using AreaApi;\nnamespace App;\npublic class Use { public int Probe() { return Shape.Area() + Shape.Area(); } }\n",
      "src/app/Neighbor.cs":
        "using AreaAlt;\nnamespace App;\npublic class Neighbor { public int Probe() { return Shape.Area(); } }\n",
    },
    hidden: "src/api",
    uses: [
      { file: "src/app/Use.cs", line: 3, token: "Area" },
      { file: "src/app/Use.cs", line: 3, token: "Area", occurrence: 2 },
      { file: "src/app/Neighbor.cs", line: 3, token: "Area" },
    ],
    declarations: [
      { file: "src/api/Shape.cs", line: 2, token: "Area" },
      { file: "src/alt/Shape.cs", line: 2, token: "Area" },
    ],
    rename: true,
    newName: "SurfaceArea",
    listedAnswers: {
      gotos: ["src/api/Shape.cs:2:47", "src/api/Shape.cs:2:47", "src/alt/Shape.cs:2:47"],
      references: [
        { coverage: "complete", sites: ["src/api/Shape.cs:2:47", "src/app/Use.cs:3:54", "src/app/Use.cs:3:69"] },
        { coverage: "complete", sites: ["src/alt/Shape.cs:2:47", "src/app/Neighbor.cs:3:59"] },
      ],
      calls: [
        "src/app/Neighbor.cs:Probe -> src/alt/Shape.cs:Area @src/app/Neighbor.cs:3:59",
        "src/app/Use.cs:Probe -> src/api/Shape.cs:Area @src/app/Use.cs:3:54",
        "src/app/Use.cs:Probe -> src/api/Shape.cs:Area @src/app/Use.cs:3:69",
      ],
      // The preview refuses a rename of a static class member call (`unsupported_syntax`) in both packages.
      renames: [
        { safe: false, sites: ["src/api/Shape.cs:2:47", "src/app/Use.cs:3:54", "src/app/Use.cs:3:69"] },
        { safe: false, sites: ["src/alt/Shape.cs:2:47", "src/app/Neighbor.cs:3:59"] },
      ],
    },
    hiddenAnswers: {
      gotos: ["not_found", "not_found", "src/alt/Shape.cs:2:47"],
      references: ["not_found", { coverage: "partial", sites: ["src/alt/Shape.cs:2:47", "src/app/Neighbor.cs:3:59"] }],
      calls: ["src/app/Neighbor.cs:Probe -> src/alt/Shape.cs:Area @src/app/Neighbor.cs:3:59"],
      renames: ["not_found", { safe: false, sites: ["src/alt/Shape.cs:2:47", "src/app/Neighbor.cs:3:59"] }],
    },
  } satisfies Omit<HiddenFileProbe, "discovery" | "policy">;

  it.each([
    { probe: JAVA_PROBE, discovery: "git untracked" },
    { probe: JAVA_PROBE, discovery: "git tracked" },
    { probe: KOTLIN_PROBE, discovery: "git untracked" },
    { probe: KOTLIN_PROBE, discovery: "git tracked" },
    { probe: CSHARP_PROBE, discovery: "git untracked" },
    { probe: CSHARP_PROBE, discovery: "git tracked" },
  ] as const)(
    "drops a hidden $probe.language target's calls, references and rename edits, and restores them ($discovery)",
    async ({ probe, discovery }) => {
      useTypeScriptEngine(
        "module rows",
        /Java' target's calls, references and rename edits, and restores them \('git un|Java' target's calls, references and rename edits, and restores them \('git |Kotlin' target's calls, references and rename edits, and restores them \('git un|Kotlin' target's calls, references and rename edits, and restores them \('git /,
      );
      await expectAnswersFollowTheDirectory({ ...probe, discovery, policy: "check" });
    },
  );

  // A file whose extension the configuration maps to TypeScript. A full discovery lists it, so an update must: an ignore
  // file that hid it and then went leaves the configuration hash as it was, and only Git's untracked listing brings the
  // file back.
  const MAPPED_TARGET = "dynamic/target.custom";
  const MAPPED_DECOY_SITES = ["decoy.ts:1:17", "near.ts:1:10", "near.ts:2:33"];
  const MAPPED_PROBE = {
    language: "TypeScript with a mapped extension",
    files: {
      [MAPPED_TARGET]: "export function area(): number { return 1; }\n",
      "main.ts": `import { area as calc } from "./${MAPPED_TARGET}";\nexport function probe() { return calc(); }\n`,
      "decoy.ts": "export function area(): number { return 2; }\n",
      "near.ts": 'import { area } from "./decoy";\nexport function near() { return area(); }\n',
    },
    hidden: "dynamic",
    options: { languageExtensions: { ".custom": "ts" } },
    uses: [
      { file: "main.ts", line: 2, token: "calc" },
      { file: "near.ts", line: 2, token: "area" },
    ],
    declarations: [
      { file: MAPPED_TARGET, line: 1, token: "area" },
      { file: "decoy.ts", line: 1, token: "area" },
    ],
    rename: true,
    listedAnswers: {
      gotos: [`${MAPPED_TARGET}:1:17`, "decoy.ts:1:17"],
      references: [
        { coverage: "complete", sites: [`${MAPPED_TARGET}:1:17`, "main.ts:1:10", "main.ts:1:18", "main.ts:2:34"] },
        { coverage: "complete", sites: MAPPED_DECOY_SITES },
      ],
      calls: [`main.ts:probe -> ${MAPPED_TARGET}:area @main.ts:2:34`, "near.ts:near -> decoy.ts:area @near.ts:2:33"],
      // The import renames the declaration and the imported name; the local alias `calc` keeps its name.
      renames: [
        { safe: true, sites: [`${MAPPED_TARGET}:1:17`, "main.ts:1:10"] },
        { safe: true, sites: MAPPED_DECOY_SITES },
      ],
    },
    hiddenAnswers: {
      gotos: ["not_found", "decoy.ts:1:17"],
      references: [
        "not_found",
        { coverage: "partial", sites: MAPPED_DECOY_SITES, unaccountedOccurrence: "main.ts:1:10" },
      ],
      calls: ["near.ts:near -> decoy.ts:area @near.ts:2:33"],
      renames: ["not_found", { safe: false, sites: MAPPED_DECOY_SITES }],
    },
  } satisfies Omit<HiddenFileProbe, "discovery" | "policy">;

  it.each([
    { discovery: "git untracked", policy: "direct update" },
    { discovery: "git untracked", policy: "check" },
    { discovery: "git untracked", policy: "manual" },
    { discovery: "git tracked", policy: "direct update" },
  ] as const)(
    "drops a hidden file with a mapped extension and restores it ($discovery, $policy)",
    async ({ discovery, policy }) => {
      await expectAnswersFollowTheDirectory({ ...MAPPED_PROBE, discovery, policy });
    },
  );

  it.each([{ policy: "direct update" }, { policy: "check" }] as const)(
    "indexes a new untracked file with a mapped extension, as a cold build does ($policy)",
    async ({ policy }) => {
      const probe = { ...MAPPED_PROBE, discovery: "git tracked", policy } as const;
      const { [MAPPED_TARGET]: target, ...visible } = MAPPED_PROBE.files;
      const root = await createProject(visible, probe.discovery);
      await buildProjectIndexIncremental(root, { ...SETTINGS, cache: "disk", ...probe.options });
      await writeFiles(root, { [MAPPED_TARGET]: target });
      await expectAnswers(root, probe, probe.listedAnswers);
    },
  );

  describe("a namespace that two files declare", () => {
    const FILES = {
      "App.csproj": "<Project />\n",
      "src/alpha/Alpha.cs": "namespace Shared;\npublic static class Alpha { public static int Run() { return 1; } }\n",
      "src/beta/Beta.cs": "namespace Shared;\npublic static class Beta { public static int Run() { return 2; } }\n",
      "src/other/Alpha.cs": "namespace Other;\npublic static class Alpha { public static int Run() { return 3; } }\n",
      "src/app/Use.cs":
        "using Shared;\nnamespace App;\npublic class Use { public int Probe() { return Alpha.Run() + Beta.Run(); } }\n",
      "src/app/Neighbor.cs":
        "using Other;\nnamespace App;\npublic class Neighbor { public int Probe() { return Alpha.Run(); } }\n",
    };
    const SITES = {
      uses: [
        { file: "src/app/Use.cs", line: 3, token: "Run" },
        { file: "src/app/Use.cs", line: 3, token: "Run", occurrence: 2 },
        { file: "src/app/Neighbor.cs", line: 3, token: "Run" },
      ],
      declarations: [
        { file: "src/alpha/Alpha.cs", line: 2, token: "Run" },
        { file: "src/beta/Beta.cs", line: 2, token: "Run" },
        { file: "src/other/Alpha.cs", line: 2, token: "Run" },
      ],
      rename: true,
      newName: "Execute",
    } satisfies ProbeSites;
    const ALPHA_SITES = ["src/alpha/Alpha.cs:2:47", "src/app/Use.cs:3:54"];
    const BETA_SITES = ["src/app/Use.cs:3:67", "src/beta/Beta.cs:2:46"];
    const OTHER_SITES = ["src/app/Neighbor.cs:3:59", "src/other/Alpha.cs:2:47"];
    const OTHER_CALL = "src/app/Neighbor.cs:Probe -> src/other/Alpha.cs:Run @src/app/Neighbor.cs:3:59";
    const BETA_CALL = "src/app/Use.cs:Probe -> src/beta/Beta.cs:Run @src/app/Use.cs:3:67";
    /** The preview reports `unsupported_syntax` for the calls at `Use.cs:3:54` and `Neighbor.cs:3:59`: those renames are unsafe. */
    const LISTED: ProbedAnswers = {
      gotos: ["src/alpha/Alpha.cs:2:47", "src/beta/Beta.cs:2:46", "src/other/Alpha.cs:2:47"],
      references: [
        { coverage: "complete", sites: ALPHA_SITES },
        { coverage: "complete", sites: BETA_SITES },
        { coverage: "complete", sites: OTHER_SITES },
      ],
      calls: [OTHER_CALL, "src/app/Use.cs:Probe -> src/alpha/Alpha.cs:Run @src/app/Use.cs:3:54", BETA_CALL],
      renames: [
        { safe: false, sites: ALPHA_SITES },
        { safe: true, sites: BETA_SITES },
        { safe: false, sites: OTHER_SITES },
      ],
    };
    /**
     * The namespace `Shared` stays declared by `Beta.cs`, so `Alpha` is gone from it, not the namespace. The two `Run`
     * that remain have partial references and unsafe renames while the call to `Alpha.Run` has no declaration.
     */
    const HIDDEN: ProbedAnswers = {
      gotos: ["not_found", "src/beta/Beta.cs:2:46", "src/other/Alpha.cs:2:47"],
      references: [
        "not_found",
        { coverage: "partial", sites: BETA_SITES },
        { coverage: "partial", sites: OTHER_SITES },
      ],
      calls: [OTHER_CALL, BETA_CALL],
      renames: ["not_found", { safe: false, sites: BETA_SITES }, { safe: false, sites: OTHER_SITES }],
    };
    const LISTED_EDGES = ["src/app/Use.cs -> src/alpha/Alpha.cs", "src/app/Use.cs -> src/beta/Beta.cs"];
    const HIDDEN_EDGES = ["src/app/Use.cs -> src/beta/Beta.cs"];

    it.each([
      { discovery: "git tracked", warm: DISK_FULL },
      { discovery: "git untracked", warm: DISK_FULL },
      { discovery: "no git", warm: MEMORY_FULL },
      { discovery: "no git", warm: DISK_FULL },
    ] as const)(
      "answers as a cold full build does while a rule hides one declarer and its negation shows it again ($discovery, $warm.name)",
      async ({ discovery, warm }) => {
        const root = await createProject(FILES, discovery);
        const check = async (answers: ProbedAnswers, fileEdges: string[]): Promise<void> => {
          // A disk cache reopened with no memory cache is the state a later process starts from; a memory cache keeps its own.
          if (warm !== MEMORY_FULL) clearMemoryCache();
          const index = await warm.build(root, { timings: {} });
          const cold = await coldSnapshot(root);
          expect(edges(index, root)).toEqual(edges(cold.index, root));
          expect(edges(index, root).filter((edge) => edge.startsWith("src/app/Use.cs"))).toEqual(fileEdges);
          const probed = await probeAnswers(root, await snapshotOf(root, index), SITES);
          expect(probed).toEqual(await probeAnswers(root, cold, SITES));
          expect(probed).toEqual(answers);
        };

        await check(LISTED, LISTED_EDGES);
        await writeFiles(root, { ".gitignore": "src/alpha/Alpha.cs\n" });
        await check(HIDDEN, HIDDEN_EDGES);
        await writeFiles(root, { ".gitignore": "src/alpha/Alpha.cs\n!src/alpha/Alpha.cs\n" });
        await check(LISTED, LISTED_EDGES);
      },
    );
  });

  describe("an agent session", () => {
    const filesOf = (root: string, snapshot: AgentProjectSnapshot): string[] =>
      snapshot.files.map((file) => normalizePath(path.relative(root, file))).sort();

    const BYTES_FILES = {
      "App.csproj": "<Project />\n",
      "Bytes/ByteSize.cs":
        "namespace Humanizer;\npublic static class ByteSize { public static int FromBytes(int count) => count; }\n",
      "Caller.cs":
        "using Humanizer;\nnamespace Scratch;\npublic static class Caller {\n    public static int Probe() => ByteSize.FromBytes(2);\n}\n",
      "Neighbor.cs":
        "using Alternative;\nnamespace Scratch;\npublic static class Neighbor {\n    public static int Probe() => ByteSize.FromBytes(2);\n}\n",
      "Decoy.cs":
        "namespace Alternative;\npublic static class ByteSize { public static int FromBytes(int count) => count; }\n",
    };
    const BYTES_PROBE = {
      uses: [
        { file: "Caller.cs", line: 4, token: "FromBytes" },
        { file: "Neighbor.cs", line: 4, token: "FromBytes" },
      ],
      declarations: [
        { file: "Bytes/ByteSize.cs", line: 2, token: "FromBytes" },
        { file: "Decoy.cs", line: 2, token: "FromBytes" },
      ],
      rename: true,
      newName: "FromSurfaceBytes",
    } satisfies ProbeSites;

    it("lists the files of a cold build through a root rule that hides a tracked file and a negation that shows it", async () => {
      const root = await createProject(BYTES_FILES, "git tracked");
      const everyFile = Object.keys(BYTES_FILES).sort();
      const check = async (expected: string[]): Promise<void> => {
        // A new session over the disk cache and no memory cache: the state a later process reopens.
        clearMemoryCache();
        const session = createAgentSession({ root, buildOptions: { ...SETTINGS, cache: "disk" } });
        const warm = await session.loadProject();
        const cold = await coldSnapshot(root);
        expect(filesOf(root, warm)).toEqual(filesOf(root, cold));
        expect(filesOf(root, warm)).toEqual(expected);
        expect(await probeAnswers(root, warm, BYTES_PROBE)).toEqual(await probeAnswers(root, cold, BYTES_PROBE));
      };

      await check(everyFile);
      await writeFiles(root, { ".gitignore": "Bytes/ByteSize.cs\n" });
      await check(everyFile.filter((file) => file !== "Bytes/ByteSize.cs"));
      await writeFiles(root, { ".gitignore": "ByteSize.cs\n!Bytes/ByteSize.cs\n" });
      await check(everyFile);
    });

    /** The split namespace of a Humanizer-like project: two files declare `Humanizer`, and a decoy declares `ByteSize` too. */
    const SPLIT_FILES = {
      ...BYTES_FILES,
      "Second/Marker.cs":
        "namespace Humanizer;\npublic static class Marker { public static int FromBytes(int count) => count; }\n",
      "Caller.cs":
        "using Humanizer;\nnamespace Scratch;\npublic static class Caller {\n    public static int Probe() => ByteSize.FromBytes(2) + Marker.FromBytes(3);\n}\n",
    };
    const SPLIT_PROBE = {
      uses: [
        { file: "Caller.cs", line: 4, token: "FromBytes" },
        { file: "Caller.cs", line: 4, token: "FromBytes", occurrence: 2 },
        { file: "Neighbor.cs", line: 4, token: "FromBytes" },
      ],
      declarations: [
        { file: "Bytes/ByteSize.cs", line: 2, token: "FromBytes" },
        { file: "Second/Marker.cs", line: 2, token: "FromBytes" },
        { file: "Decoy.cs", line: 2, token: "FromBytes" },
      ],
      rename: true,
      detail: true,
      newName: "FromSurfaceBytes",
    } satisfies ProbeSites;
    /** While `ByteSize.cs` is listed, the call to `ByteSize.FromBytes` is the one that has an unsafe rename. */
    const SPLIT_LISTED: ProbedAnswers = {
      gotos: ["Bytes/ByteSize.cs:2:50", "Second/Marker.cs:2:48", "Decoy.cs:2:50"],
      references: [
        { coverage: "complete", sites: ["Bytes/ByteSize.cs:2:50", "Caller.cs:4:43"] },
        { coverage: "complete", sites: ["Caller.cs:4:65", "Second/Marker.cs:2:48"] },
        { coverage: "complete", sites: ["Decoy.cs:2:50", "Neighbor.cs:4:43"] },
      ],
      calls: [
        "Caller.cs:Probe -> Bytes/ByteSize.cs:FromBytes @Caller.cs:4:43",
        "Caller.cs:Probe -> Second/Marker.cs:FromBytes @Caller.cs:4:65",
        "Neighbor.cs:Probe -> Decoy.cs:FromBytes @Neighbor.cs:4:43",
      ],
      renames: [
        {
          safe: false,
          sites: ["Bytes/ByteSize.cs:2:50", "Caller.cs:4:43"],
          warnings: ["unsupported_syntax:Caller.cs:4:43"],
        },
        { safe: true, sites: ["Caller.cs:4:65", "Second/Marker.cs:2:48"], warnings: [] },
        {
          safe: false,
          sites: ["Decoy.cs:2:50", "Neighbor.cs:4:43"],
          warnings: ["unsupported_syntax:Neighbor.cs:4:43"],
        },
      ],
      uses: ["Caller.cs:Probe -> Bytes/ByteSize.cs:ByteSize @", "Neighbor.cs:Probe -> Decoy.cs:ByteSize @"],
    };
    /**
     * `Humanizer` stays declared by `Marker.cs`, so the call to `Marker.FromBytes` keeps its `uses` edge, and its rename
     * warns about the call and about a reference that no longer has every declaration. `ByteSize` has no declaration.
     */
    const SPLIT_HIDDEN: ProbedAnswers = {
      gotos: ["not_found", "Second/Marker.cs:2:48", "Decoy.cs:2:50"],
      references: [
        "not_found",
        { coverage: "partial", sites: ["Caller.cs:4:65", "Second/Marker.cs:2:48"] },
        { coverage: "partial", sites: ["Decoy.cs:2:50", "Neighbor.cs:4:43"] },
      ],
      calls: [
        "Caller.cs:Probe -> Second/Marker.cs:FromBytes @Caller.cs:4:65",
        "Neighbor.cs:Probe -> Decoy.cs:FromBytes @Neighbor.cs:4:43",
      ],
      renames: [
        "not_found",
        {
          safe: false,
          sites: ["Caller.cs:4:65", "Second/Marker.cs:2:48"],
          warnings: ["unresolved_reference:Second/Marker.cs:2:48", "unsupported_syntax:Caller.cs:4:65"],
        },
        {
          safe: false,
          sites: ["Decoy.cs:2:50", "Neighbor.cs:4:43"],
          warnings: ["unresolved_reference:Decoy.cs:2:50", "unsupported_syntax:Neighbor.cs:4:43"],
        },
      ],
      uses: ["Caller.cs:Probe -> Second/Marker.cs:Marker @", "Neighbor.cs:Probe -> Decoy.cs:ByteSize @"],
    };

    it("answers as a cold build does while a nested negation overrides Git's exclude file, from the reopened disk cache", async () => {
      const root = await createProject(SPLIT_FILES, "git tracked");
      const everyFile = Object.keys(SPLIT_FILES).sort();
      const check = async (expected: ProbedAnswers, files: string[]): Promise<void> => {
        // A new session over the disk cache and no memory cache: the state a later process reopens.
        clearMemoryCache();
        const warm = await createAgentSession({ root, buildOptions: { ...SETTINGS, cache: "disk" } }).loadProject();
        const cold = await coldSnapshot(root);
        const answers = await probeAnswers(root, warm, SPLIT_PROBE);
        expect(answers).toEqual(await probeAnswers(root, cold, SPLIT_PROBE));
        expect(answers).toEqual(expected);
        expect(filesOf(root, warm)).toEqual(files);
      };
      const withoutByteSize = everyFile.filter((file) => file !== "Bytes/ByteSize.cs");

      await check(SPLIT_LISTED, everyFile);
      await writeFiles(root, { ".git/info/exclude": "ByteSize.cs\n" });
      await check(SPLIT_HIDDEN, withoutByteSize);
      // A rule in a nested ignore file outranks the exclude file, so the negation shows the file again.
      await writeFiles(root, { "Bytes/.gitignore": "!ByteSize.cs\n" });
      await check(SPLIT_LISTED, everyFile);
      await fsp.rm(path.join(root, "Bytes/.gitignore"));
      await check(SPLIT_HIDDEN, withoutByteSize);
    });

    it("refreshes in the same session when an untracked directory hides itself without changing the configuration, and when it shows again", async () => {
      useTypeScriptEngine("module rows");
      const root = await createProject(JAVA_PROBE.files, "git untracked");
      const session = createAgentSession({
        root,
        buildOptions: { ...SETTINGS, cache: "disk" },
        freshness: { policy: "auto" },
      });
      const hiddenFile = "src/api/Shape.java";
      const ignoreFile = path.join(root, "src/api/.gitignore");
      const expectAnswers = async (expected: ProbedAnswers): Promise<void> => {
        const warm = await session.loadProject();
        const cold = await coldSnapshot(root);
        expect(filesOf(root, warm)).toEqual(filesOf(root, cold));
        const answers = await probeAnswers(root, warm, JAVA_PROBE);
        expect(answers).toEqual(await probeAnswers(root, cold, JAVA_PROBE));
        expect(answers).toEqual(expected);
      };
      const configHash = (await computeConfigHash(root)).hash;

      await expectAnswers(JAVA_PROBE.listedAnswers);
      await writeFiles(root, { "src/api/.gitignore": "*\n" });
      expect((await computeConfigHash(root)).hash).toBe(configHash);
      session.markChanged?.();
      expect(await session.checkFreshness?.()).toMatchObject({ state: "refreshed" });
      await expectAnswers(JAVA_PROBE.hiddenAnswers);
      expect(filesOf(root, await session.loadProject())).not.toContain(hiddenFile);

      await fsp.rm(ignoreFile);
      expect((await computeConfigHash(root)).hash).toBe(configHash);
      session.markChanged?.();
      expect(await session.checkFreshness?.()).toMatchObject({ state: "refreshed" });
      await expectAnswers(JAVA_PROBE.listedAnswers);
      expect(filesOf(root, await session.loadProject())).toContain(hiddenFile);
    });
  });
});

describe("an indexed file with a mapped extension that an edit changes", () => {
  const options = { languageExtensions: MAPPED_EXTENSIONS };

  it.each(
    MAPPED_EDITS.flatMap((edit) =>
      (["direct update", "check", "manual"] as const).map((policy) => ({ name: edit.name, edit, policy })),
    ),
  )("answers as a cold build does ($name, $policy)", async ({ edit, policy }) => {
    // The edit keeps the size of the file or changes it, as the fixture says: an equal-size edit has only its mtime to show.
    expect(Buffer.byteLength(edit.after) === Buffer.byteLength(edit.before)).toBe(edit.keepsSize);
    const root = await createProject(edit.committed, "git tracked");
    await writeMappedFile(root, edit, "before");
    // An earlier update indexed the untracked file, so the manifest holds it. Git reports nothing about an edit to it.
    const first = await buildProjectIndexIncremental(root, { ...SETTINGS, cache: "disk", ...options });
    expect(first.byFile.has(fileIdentityKey(path.join(root, edit.file)))).toBe(true);
    await writeMappedFile(root, edit, "after");

    const warm = await probeAnswers(root, await reopen(root, { policy, options }), edit.sites);

    expect(warm).toEqual(await probeAnswers(root, await coldSnapshot(root, options), edit.sites));
    expect(warm).toEqual(edit.expected);
  });
});
