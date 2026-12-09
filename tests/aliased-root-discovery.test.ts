import fsp from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import { buildProjectIndex, buildProjectIndexIncremental, listProjectFiles } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase, loadManifest } from "../src/indexer/build-cache.js";
import type { BuildOptions } from "../src/indexer/types.js";
import { listTrackedFiles, setGitExecutableForTests } from "../src/util/git.js";
import { normalizePath } from "../src/util/paths.js";
import { ALIAS_KINDS, canListRoot, createRootAliasRegistry, type AliasKind } from "./helpers/aliased-roots.js";
import {
  createTempRootRegistry,
  mkTmpDir,
  tryCreateDirectorySymlink,
  tryCreateFileSymlink,
} from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";
import { gitCommandsOf } from "./helpers/git-trace.js";
import { coldSnapshot, probeAnswers, writeFiles, type ProbedAnswers, type ProbeSites } from "./helpers/warm-builds.js";

/**
 * A project root that is spelled through an alias (a junction or symbolic link, a `subst` drive, an 8.3 short path)
 * lists and indexes what the same project lists at its real root: Git's listing and ignore rules decide, the paths
 * keep the spelling the caller gave, and nothing outside the real root comes in.
 */
const roots = createTempRootRegistry();
const aliases = createRootAliasRegistry();
const diskCaches: Array<{ root: string; options: BuildOptions }> = [];

afterEach(async () => {
  setGitExecutableForTests(null);
  delete process.env.CODEGRAPH_FAKE_GIT;
  for (const { root, options } of diskCaches.splice(0)) closeDiskCacheDatabase(root, options);
  clearMemoryCache();
  // Remove an alias before the directory it names goes, so nothing removes that directory through the alias.
  await aliases.release();
  await roots.cleanup();
});

const SETTINGS = { threads: 1, logLevel: "silent" } as const satisfies BuildOptions;

/** The project root is the repository root, or its `app` directory. */
type Layout = "repository" | "subdirectory";

/** `file`, spelled relative to the repository root. */
const inRepository = (layout: Layout, file: string): string => (layout === "repository" ? file : `app/${file}`);

function initRepository(directory: string): void {
  runGit(directory, ["init", "-q"]);
  runGit(directory, ["config", "core.autocrlf", "false"]);
}

function commitAll(directory: string, message: string): void {
  runGit(directory, ["add", "-A"]);
  runGit(directory, ["commit", "-qm", message]);
}

/** The repository at `repository`, with the committed `files`. */
async function createRepository(repository: string, files: Readonly<Record<string, string>>): Promise<string> {
  await fsp.mkdir(repository, { recursive: true });
  initRepository(repository);
  await writeFiles(repository, files);
  commitAll(repository, "seed");
  return repository;
}

const projectRootOf = (layout: Layout, repository: string): string =>
  layout === "repository" ? repository : path.join(repository, "app");

describe("a superproject with an initialized submodule, reached through an alias of its project root", () => {
  // The superproject ignores `*.gen.ts`, which does not reach into the submodule: its tracked `lib.gen.ts` stays. Its
  // `.git/info/exclude` hides `excluded.ts`, a rule that only Git's own listing knows. The submodule's own ignore file
  // hides `skipped.ts`, and its untracked `fresh.ts` is listed by a Git child of the submodule, not of the project.
  const FILES = ["main.ts", "plugins/lib/fresh.ts", "plugins/lib/lib.gen.ts"];
  const MAIN =
    'import { gen } from "./plugins/lib/lib.gen";\nimport { fresh } from "./plugins/lib/fresh";\n' +
    'import { excludedFn } from "./excluded";\nexport function run() { return gen() + fresh() + excludedFn(); }\n';
  const PROBE: ProbeSites = {
    uses: [
      { file: "main.ts", line: 4, token: "gen" },
      { file: "main.ts", line: 4, token: "fresh" },
      { file: "main.ts", line: 4, token: "excludedFn" },
    ],
    declarations: [
      { file: "plugins/lib/fresh.ts", line: 1, token: "fresh" },
      { file: "plugins/lib/lib.gen.ts", line: 1, token: "gen" },
    ],
    rename: true,
    detail: true,
  };

  type Superproject = { directory: string; root: string; answers: ProbedAnswers };

  async function createSuperproject(layout: Layout): Promise<Superproject> {
    const directory = await fsp.realpath(await mkTmpDir("cg-alias-super-"));
    const at = (file: string): string => inRepository(layout, file);
    const library = await createRepository(path.join(directory, "library"), {
      "lib.gen.ts": "export function gen() { return 2; }\n",
    });
    const repository = await createRepository(path.join(directory, "super"), {
      ".gitignore": "*.gen.ts\n",
      [at("main.ts")]: MAIN,
    });
    const submodule = ["-c", "protocol.file.allow=always", "submodule", "add", "-q", normalizePath(library)];
    runGit(repository, [...submodule, at("plugins/lib")]);
    runGit(repository, ["commit", "-qm", "submodule"]);
    await writeFiles(repository, {
      [at("plugins/lib/fresh.ts")]: "export function fresh() { return 3; }\n",
      [at("plugins/lib/skipped.ts")]: "export function skipped() { return 4; }\n",
      [at("plugins/lib/.gitignore")]: "skipped.ts\n",
      [at("excluded.ts")]:
        'import { fresh } from "./plugins/lib/fresh";\nexport function excludedFn() { return fresh(); }\n',
      ".git/info/exclude": `${at("excluded.ts")}\n`,
    });
    const root = projectRootOf(layout, repository);
    return { directory, root, answers: await probeAnswers(root, await coldSnapshot(root, SETTINGS), PROBE) };
  }

  function describeLayout(layout: Layout, title: string): void {
    describe(title, () => {
      const kinds: readonly AliasKind[] = layout === "repository" ? ALIAS_KINDS : ["junction"];
      let superproject: Superproject | undefined;

      beforeAll(async () => {
        superproject = await createSuperproject(layout);
      }, 120_000);

      afterAll(async () => {
        if (!superproject) return;
        await fsp.rm(superproject.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      });

      it("lists and answers at its real root from Git's listing", () => {
        const { answers } = superproject!;
        expect(answers.gotos).toEqual(["plugins/lib/lib.gen.ts:1:17", "plugins/lib/fresh.ts:1:17", "not_found"]);
        expect(answers.references[0]).toEqual({
          coverage: "complete",
          sites: ["main.ts:2:10", "main.ts:4:40", "plugins/lib/fresh.ts:1:17"],
        });
        expect(answers.renames[0]).toMatchObject({
          safe: true,
          sites: ["main.ts:2:10", "main.ts:4:40", "plugins/lib/fresh.ts:1:17"],
        });
        // `excludedFn` is hidden, so it is not among the callers of `fresh`.
        expect(answers.calls).toEqual([
          "main.ts:run -> plugins/lib/fresh.ts:fresh @main.ts:4:40",
          "main.ts:run -> plugins/lib/lib.gen.ts:gen @main.ts:4:32",
        ]);
      });

      it.for(kinds)(
        "lists and answers through a %s as at its real root",
        { timeout: 60_000 },
        async (kind, context) => {
          const { root, answers } = superproject!;
          const alias = await aliases.create(kind, root, context);
          const at = (file: string): string => normalizePath(path.join(alias, file));

          // The submodule's untracked file keeps the alias spelling, and neither hidden file comes back.
          expect(await listProjectFiles(alias)).toEqual(FILES.map(at));
          expect(await probeAnswers(alias, await coldSnapshot(alias, SETTINGS), PROBE)).toEqual(answers);

          // A later process reads the project from the disk cache.
          const options = { ...SETTINGS, cache: "disk", cacheDir: await roots.create("cg-alias-cache-") } as const;
          diskCaches.push({ root: alias, options });
          await buildProjectIndex(alias, options);
          clearMemoryCache();
          const session = createAgentSession({ root: alias, buildOptions: options, freshness: { policy: "manual" } });
          expect(await probeAnswers(alias, await session.loadProject(), PROBE)).toEqual(answers);
        },
      );
    });
  }

  describeLayout("repository", "when the project root is the repository root");
  describeLayout("subdirectory", "when the project root is a directory of the repository");
});

describe("a link that leaves the project, through an alias of its root", () => {
  /**
   * The outside directory shares the project directory's name as a prefix, so a check that compares path text lets its
   * files in. The links point at it from `src`, and are untracked or committed (Git lists the files below a Windows
   * junction as the project's own).
   */
  async function createLinkedProject(committed: boolean): Promise<{ root: string; linked: boolean }> {
    const parent = await fsp.realpath(await roots.create("cg-alias-links-"));
    const root = await createRepository(path.join(parent, "project"), {
      "src/app.ts":
        'import { inside } from "./inside";\nimport { secret } from "./sibling-link/secret";\nexport const app = inside + secret;\n',
      "src/inside.ts": "export const inside = 1;\n",
    });
    const outside = path.join(parent, "project-sibling");
    await writeFiles(outside, {
      "secret.ts": "export const secret = 7;\n",
      "file.ts": "export const fileSecret = 8;\n",
    });
    const linked = await tryCreateDirectorySymlink(outside, path.join(root, "src/sibling-link"));
    // A file link needs a privilege on Windows, where the junction is the link that Git and the index meet.
    if (linked && process.platform !== "win32") {
      await tryCreateFileSymlink(path.join(outside, "file.ts"), path.join(root, "src/file-link.ts"));
    }
    if (committed) commitAll(root, "links");
    return { root, linked };
  }

  it.for(["untracked", "committed"] as const)(
    "is never listed, indexed or recorded, as at the real root (%s links)",
    { timeout: 60_000 },
    async (state, context) => {
      const { root, linked } = await createLinkedProject(state === "committed");
      if (!linked) context.skip("This account may not create directory links.");
      // Git lists the link, or the files below it, as the project's own: their real paths are what lie outside.
      expect(runGit(root, ["ls-files", "--cached", "--others", "--exclude-standard"])).toContain("src/sibling-link");
      const alias = await aliases.create("junction", root, context);
      const relative = (target: string, files: Iterable<string>): string[] =>
        [...files].map((file) => normalizePath(path.relative(target, file))).sort();

      const builds: Array<{ build: string; target: string; files: string[] }> = [];
      for (const target of [root, alias]) {
        const disk = { ...SETTINGS, cache: "disk", cacheDir: await roots.create("cg-alias-links-cache-") } as const;
        diskCaches.push({ root: target, options: disk });
        const loadSession = async () =>
          await createAgentSession({ root: target, buildOptions: disk, freshness: { policy: "manual" } }).loadProject();
        builds.push({ build: "listing", target, files: relative(target, await listProjectFiles(target)) });
        for (const [build, index] of [
          ["memory", await buildProjectIndexIncremental(target, { ...SETTINGS, cache: "memory" })],
          ["disk", await buildProjectIndexIncremental(target, disk)],
          ["session", (await loadSession()).index],
        ] as const) {
          builds.push({
            build,
            target,
            files: relative(
              target,
              [...index.byFile.values()].map((module) => module.file),
            ),
          });
          // The import that stays inside the root resolves, and the two that name a link leave the file graph.
          const fileEdges = index.graph.edges.flatMap((edge) =>
            edge.to.type === "file" ? [`${edge.raw} -> ${normalizePath(path.relative(target, edge.to.path))}`] : [],
          );
          expect(fileEdges, `${build} at ${target}`).toEqual(["./inside -> src/inside.ts"]);
        }
        const manifest = await loadManifest(target, disk);
        builds.push({ build: "manifest", target, files: relative(target, Object.keys(manifest?.files ?? {})) });
      }

      for (const { build, target, files } of builds) {
        expect(files, `${build} at ${target}`).toEqual(["src/app.ts", "src/inside.ts"]);
      }
    },
  );
});

/** `main.ts` and `other.ts` are tracked, `fresh.ts` is untracked, and `excluded.ts` is hidden by Git's own exclude file. */
async function createProject(layout: Layout): Promise<{ repository: string; root: string }> {
  const at = (file: string): string => inRepository(layout, file);
  const parent = await fsp.realpath(await roots.create("cg-alias-project-"));
  const repository = await createRepository(path.join(parent, "project"), {
    [at("main.ts")]: 'import { other } from "./other";\nexport const main = other;\n',
    [at("other.ts")]: "export const other = 1;\n",
  });
  await writeFiles(repository, {
    [at("fresh.ts")]: "export const fresh = 1;\n",
    [at("excluded.ts")]: "export const excluded = 1;\n",
    ".git/info/exclude": `${at("excluded.ts")}\n`,
  });
  return { repository, root: projectRootOf(layout, repository) };
}

/** What Git lists in that project. A scan lists `excluded.ts` as well. */
const GIT_LISTING = ["fresh.ts", "main.ts", "other.ts"];

describe("the Git children that a project root starts through an alias", () => {
  it.for(["repository", "subdirectory"] as const)(
    "are the Git children that its real root starts, for a listing and for each update (%s)",
    { timeout: 120_000 },
    async (layout, context) => {
      const { root } = await createProject(layout);
      const optionsOf = (cacheDir: string) => ({ ...SETTINGS, cache: "disk", cacheDir }) as const;
      // An update lists the project again when the configuration that it hashes changed or cannot be read. A root that
      // this runtime cannot list (see `canListRoot`) has no readable configuration, so only a root that it can list is
      // compared by the Git children it starts. Every root is compared by the files it lists.
      const targets = [
        { label: "real root", root, listable: true, options: optionsOf(await roots.create("cg-alias-cache-")) },
      ];
      // Git answers in the spelling of the directory it starts in, so each kind of alias that this machine makes counts.
      for (const kind of layout === "repository" ? ALIAS_KINDS : (["junction"] as const)) {
        const alias = await aliases.tryCreate(kind, root);
        if ("path" in alias) {
          targets.push({
            label: kind,
            root: alias.path,
            listable: await canListRoot(alias.path),
            options: optionsOf(await roots.create("cg-alias-cache-")),
          });
        }
      }
      if (targets.length === 1) context.skip("No alias of the project root can be made here.");
      for (const target of targets) diskCaches.push({ root: target.root, options: target.options });
      type Target = (typeof targets)[number];
      const relativeFiles = (target: Target, files: Iterable<string>): string[] =>
        [...files].map((file) => normalizePath(path.relative(target.root, file))).sort();
      const update = async (target: Target): Promise<string[]> => {
        const index = await buildProjectIndexIncremental(target.root, target.options);
        return relativeFiles(
          target,
          [...index.byFile.values()].map((module) => module.file),
        );
      };
      const phases: Array<{ name: string; before?: () => Promise<void>; run: (target: Target) => Promise<string[]> }> =
        [
          { name: "a bare listing", run: async (target) => relativeFiles(target, await listProjectFiles(target.root)) },
          { name: "a cold build", run: update },
          { name: "an update that finds nothing", run: update },
          {
            name: "an update of one file",
            before: () =>
              writeFiles(root, { "main.ts": 'import { other } from "./other";\nexport const main = other + 1;\n' }),
            run: update,
          },
        ];

      for (const phase of phases) {
        await phase.before?.();
        const seen: Array<{ label: string; listable: boolean; commands: string[]; files: string[] }> = [];
        for (const target of targets) {
          let files: string[] = [];
          const commands = await gitCommandsOf(async () => {
            files = await phase.run(target);
          });
          seen.push({ label: target.label, listable: target.listable, commands, files });
        }
        const [real, ...aliased] = seen;
        // Git hides `excluded.ts` and a scan lists it, so each root listed from Git's answer.
        expect(real!.files, phase.name).toEqual(GIT_LISTING);
        expect(real!.commands, phase.name).toContain("ls-files");
        for (const alias of aliased) {
          expect(alias.files, `${phase.name} through a ${alias.label}`).toEqual(real!.files);
          if (alias.listable) {
            expect(alias.commands, `${phase.name} through a ${alias.label}`).toEqual(real!.commands);
          }
        }
      }
    },
  );
});

/**
 * Git reports the real path of a worktree, whatever spelling it started in, so a junction or a symbolic link never shows
 * the alias spellings that the listing code also accepts. A Git that echoes the spelling it started in, or lists
 * absolute paths, is simulated by a wrapper that runs the real Git and rewrites only those answers.
 */
describe("a Git that reports the spelling of the alias", () => {
  const WRAPPER = [
    'const { spawnSync } = require("node:child_process");',
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    "const fake = JSON.parse(process.env.CODEGRAPH_FAKE_GIT);",
    "const args = process.argv.slice(2);",
    'const result = spawnSync("git", args, { cwd: process.cwd(), windowsHide: true, maxBuffer: 1 << 28 });',
    "let stdout = result.stdout;",
    "const startedAt = () => {",
    "  try { return fs.realpathSync.native(process.cwd()) === fake.at; } catch { return false; }",
    "};",
    "const rewrite = (answer) => {",
    '  fs.appendFileSync(fake.log, args.join(" ") + "\\n");',
    "  stdout = Buffer.from(answer);",
    "};",
    'if (fake.toplevel && args[0] === "rev-parse" && args.includes("--show-toplevel") && startedAt()) {',
    '  rewrite((args.includes("--is-inside-work-tree") ? "true\\n" : "") + fake.toplevel + "\\n");',
    '} else if (fake.absolute && args[0] === "ls-files" && args[1] === "-z" && startedAt()) {',
    '  const records = stdout.toString("utf8").split("\\0").filter(Boolean);',
    '  rewrite(records.map((record) => path.join(fake.absolute, record) + "\\0").join(""));',
    "}",
    "if (stdout) process.stdout.write(stdout);",
    "if (result.stderr) process.stderr.write(result.stderr);",
    "process.exit(result.status === null ? 1 : result.status);",
  ].join("\n");

  /**
   * Starts the wrapper for every Git child. `at` is the real path of the directory whose answers it rewrites. Resolves
   * to the Git commands that it rewrote, so that a test knows its Git was asked the question it answers.
   */
  async function useGit(fake: { at: string; toplevel?: string; absolute?: string }): Promise<() => Promise<string[]>> {
    const directory = await roots.create("cg-fake-git-");
    const script = path.join(directory, "fake-git.cjs");
    const log = path.join(directory, "rewritten.log");
    await fsp.writeFile(script, WRAPPER, "utf8");
    process.env.CODEGRAPH_FAKE_GIT = JSON.stringify({ ...fake, log });
    setGitExecutableForTests(process.execPath, [script]);
    return async () => (await fsp.readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
  }

  const TOPLEVEL_QUESTION = "rev-parse --is-inside-work-tree --show-toplevel";

  it.for(ALIAS_KINDS)("lists from Git when it reports the root as a %s spells it", async (kind, context) => {
    const { root } = await createProject("repository");
    const alias = await aliases.create(kind, root, context);
    const rewritten = await useGit({ at: root, toplevel: normalizePath(alias) });

    expect(await listProjectFiles(alias)).toEqual(GIT_LISTING.map((file) => normalizePath(path.join(alias, file))));
    expect(await rewritten()).toContain(TOPLEVEL_QUESTION);
  });

  it.for(ALIAS_KINDS)("lists from Git when it reports the repository as a %s spells it", async (kind, context) => {
    const { repository, root } = await createProject("subdirectory");
    const alias = await aliases.create(kind, repository, context);
    const aliasedRoot = projectRootOf("subdirectory", alias);
    const rewritten = await useGit({ at: root, toplevel: normalizePath(alias) });

    expect(await listProjectFiles(aliasedRoot)).toEqual(
      GIT_LISTING.map((file) => normalizePath(path.join(aliasedRoot, file))),
    );
    expect(await rewritten()).toContain(TOPLEVEL_QUESTION);
  });

  it("scans the file system when the repository Git reports does not hold the root", async (context) => {
    const { root } = await createProject("repository");
    const alias = await aliases.create("junction", root, context);
    const elsewhere = await fsp.realpath(await roots.create("cg-elsewhere-"));
    const rewritten = await useGit({ at: root, toplevel: normalizePath(elsewhere) });

    // A scan does not read Git's own exclude file, so `excluded.ts` is listed with the rest.
    expect(await listProjectFiles(alias)).toEqual(
      ["excluded.ts", ...GIT_LISTING].sort().map((file) => normalizePath(path.join(alias, file))),
    );
    expect(await rewritten()).toContain(TOPLEVEL_QUESTION);
  });

  it("gives the alias spelling to the absolute paths that Git lists", async (context) => {
    const { root } = await createProject("repository");
    const alias = await aliases.create("junction", root, context);
    const rewritten = await useGit({ at: root, absolute: root });

    expect((await listTrackedFiles(alias)).sort()).toEqual(
      ["main.ts", "other.ts"].map((file) => normalizePath(path.join(alias, file))),
    );
    expect(await rewritten()).toEqual(["ls-files -z"]);
  });
});
