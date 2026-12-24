import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentSession, type AgentSession } from "../src/agent/session.js";
import type { BuildOptions, ProjectIndex } from "../src/index.js";
import { setGitExecutableForTests } from "../src/util/git.js";
import { normalizePath } from "../src/util/paths.js";
import { recordFileProbes } from "./helpers/file-probes.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";

const BUILD_OPTIONS: BuildOptions = { cache: "disk", threads: 1, useNativeWorkers: false, logLevel: "silent" };
const CONFIG = "codegraph.config.json";

afterEach(() => setGitExecutableForTests(null));

function openSession(root: string): AgentSession {
  return createAgentSession({ root, buildOptions: BUILD_OPTIONS, freshness: { policy: "auto" } });
}

/** A committed project whose index a session has written, so that the next session plans from the manifest. */
async function indexedProject(files: Record<string, string>): Promise<string> {
  const root = await createTempProjectRoot(
    "cg-session-load-",
    Object.entries(files).map(([file, contents]) => ({ path: file, contents })),
  );
  runGit(root, ["init", "-q"]);
  runGit(root, ["add", "-A"]);
  runGit(root, ["commit", "-qm", "seed"]);
  await openSession(root).loadProject({ symbolGraph: "skip" });
  return root;
}

/** Replaces Git by one that writes `text` to `file` whenever `command` has read the worktree. */
async function editAfter(command: string, file: string, text: string): Promise<void> {
  const lines = [
    'import { spawnSync } from "node:child_process";',
    'import fs from "node:fs";',
    "const args = process.argv.slice(2);",
    'const result = spawnSync("git", args, { windowsHide: true });',
    `if (args[0] === ${JSON.stringify(command)}) fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(text)});`,
    "process.stdout.write(result.stdout);",
    "process.stderr.write(result.stderr);",
    "process.exitCode = result.status ?? 1;",
  ];
  const scriptRoot = await createTempProjectRoot("cg-editing-git-", [{ path: "git.mjs", contents: lines.join("\n") }]);
  setGitExecutableForTests(process.execPath, [path.join(scriptRoot, "git.mjs")]);
}

/** The project files that `file` imports, relative to the root. */
function importedFiles(index: ProjectIndex, root: string, file: string): string[] {
  const from = normalizePath(path.join(root, file));
  return index.graph.edges.flatMap((edge) =>
    edge.from === from && edge.to.type === "file" ? [normalizePath(path.relative(root, edge.to.path))] : [],
  );
}

function definedNames(index: ProjectIndex): string[] {
  return [...index.byFile.values()].flatMap((module) => module.locals.map((definition) => definition.localName));
}

describe("an edit that lands while a session loads", () => {
  it("is found by the next check when Git had already compared the file", async () => {
    const root = await indexedProject({ "main.ts": "export function before(): void {}\n" });
    const session = openSession(root);

    await editAfter("diff", path.join(root, "main.ts"), "export function afterTheDiff(): void {}\n");
    const loaded = await session.loadProject({ symbolGraph: "skip" });
    setGitExecutableForTests(null);
    expect(definedNames(loaded.index)).toEqual(["before"]);

    expect(await session.checkFreshness!()).toMatchObject({ state: "refreshed" });
    const reloaded = await session.loadProject({ symbolGraph: "skip" });
    expect(definedNames(reloaded.index)).toEqual(["afterTheDiff"]);
  });

  it("is found by the next check when the session had already read its settings", async () => {
    const root = await indexedProject({
      "main.ts": 'import { value } from "value";\nexport const main = value;\n',
      "one/value.ts": "export const value = 1;\n",
      "two/value.ts": "export const value = 2;\n",
      [CONFIG]: '{ "graph": { "resolutionHints": ["one"] } }\n',
    });
    const session = openSession(root);

    await editAfter("ls-files", path.join(root, CONFIG), '{ "graph": { "resolutionHints": ["two"] } }\n');
    const loaded = await session.loadProject({ symbolGraph: "skip" });
    setGitExecutableForTests(null);
    expect(importedFiles(loaded.index, root, "main.ts")).toEqual(["one/value.ts"]);

    expect(await session.checkFreshness!()).toMatchObject({ state: "refreshed" });
    const reloaded = await session.loadProject({ symbolGraph: "skip" });
    expect(importedFiles(reloaded.index, root, "main.ts")).toEqual(["two/value.ts"]);
  });
});

describe.each([
  { kind: "in a folder without Git", git: false, cache: "disk" },
  { kind: "with the memory cache", git: true, cache: "memory" },
  { kind: "with the memory cache in a folder without Git", git: false, cache: "memory" },
] as const)("a change that lands while a session loads $kind", ({ git, cache }) => {
  const files = { "main.ts": "export function main(): void {}\n", "other.ts": "export function other(): void {}\n" };
  const changes = [
    { change: "an edit", file: "main.ts", text: "export function edited(): void {}\n", names: ["edited", "other"] },
    {
      change: "a new file",
      file: "added.ts",
      text: "export function added(): void {}\n",
      names: ["added", "main", "other"],
    },
    { change: "a deletion", file: "other.ts", text: undefined, names: ["main"] },
  ];

  it.each(changes)("is not reported fresh: $change", async ({ file, text, names }) => {
    const root = await createTempProjectRoot(
      "cg-session-load-change-",
      Object.entries(files).map(([name, contents]) => ({ path: name, contents })),
    );
    if (git) {
      runGit(root, ["init", "-q"]);
      runGit(root, ["add", "-A"]);
      runGit(root, ["commit", "-qm", "seed"]);
    }
    const options: BuildOptions = { ...BUILD_OPTIONS, cache };
    if (cache === "disk") {
      await createAgentSession({ root, buildOptions: options }).loadProject({ symbolGraph: "skip" });
    }
    let pending = true;
    const session = createAgentSession({
      root,
      freshness: { policy: "auto" },
      buildOptions: {
        ...options,
        // The build has read every file that it listed.
        onProgress: ({ phase }) => {
          if (phase !== "complete" || !pending) return;
          pending = false;
          if (text === undefined) fs.rmSync(path.join(root, file));
          else fs.writeFileSync(path.join(root, file), text);
        },
      },
    });

    const loaded = await session.loadProject({ symbolGraph: "skip" });
    expect(pending).toBe(false);
    expect(definedNames(loaded.index).sort()).toEqual(["main", "other"]);

    expect(await session.checkFreshness!()).toMatchObject({ state: "refreshed" });
    const reloaded = await session.loadProject({ symbolGraph: "skip" });
    expect(definedNames(reloaded.index).sort()).toEqual(names);
  });
});

describe("the work of a session load that finds nothing changed", () => {
  it("looks at each source file twice: for its stat and for its confinement", async () => {
    const files = { "main.ts": "export const main = 1;\n", "src/other.ts": "export const other = 1;\n" };
    const root = await indexedProject(files);
    const session = openSession(root);

    const probes = recordFileProbes();
    try {
      await session.loadProject({ symbolGraph: "skip" });
    } finally {
      probes.stop();
    }

    const looks = Object.keys(files).map((file) => {
      const target = path.resolve(root, file);
      return [file, probes.paths().filter((probed) => probed === target).length];
    });
    expect(Object.fromEntries(looks)).toEqual({ "main.ts": 2, "src/other.ts": 2 });
  });
});
