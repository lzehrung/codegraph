import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAgentSession,
  type AgentFreshnessPolicy,
  type AgentProjectSnapshot,
  type AgentSession,
} from "../src/agent/session.js";
import { goToDefinition } from "../src/index.js";
import { normalizePath } from "../src/util/paths.js";
import { createTempRootRegistry, fileSystemIgnoresCase } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";
import { bindings, coldSnapshot, detailedEdges, writeFiles } from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  await roots.cleanup();
});

const SETTINGS = { threads: 1, logLevel: "silent" } as const;

function json(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function work(value: number): string {
  return `export function work(): number {\n  return ${value};\n}\n`;
}

const CLIENT = 'import { work } from "@use/worker";\n\nexport function dispatch(): number {\n  return work();\n}\n';

/** A config that points `@use/*` at `directory`, from the directory of the config file that holds it. */
function aliasConfig(baseUrl: string, directory: "one" | "second"): string {
  return json({ compilerOptions: { baseUrl, paths: { "@use/*": [`${directory}/*`] } } });
}

const SOURCES: Record<string, string> = {
  "package.json": json({ name: "config-freshness", type: "module" }),
  ".gitignore": "node_modules/\n",
  "one/worker.ts": work(1),
  "second/worker.ts": work(2),
  "src/client.ts": CLIENT,
};

const PACKAGE_REQUEST = "@cfg/aliases/base.json";
const PACKAGE_BASE = "node_modules/@cfg/aliases/base.json";
const PACKAGE_FILES: Record<string, string> = {
  "tsconfig.json": json({ extends: PACKAGE_REQUEST }),
  "node_modules/@cfg/aliases/package.json": json({ name: "@cfg/aliases", version: "1.0.0" }),
};

type SessionCase = { name: string; cache: "disk" | "memory"; policy: AgentFreshnessPolicy; git: boolean };

const SESSION_CASES: readonly SessionCase[] = (["disk", "memory"] as const).flatMap((cache) =>
  (["auto", "check"] as const).flatMap((policy) =>
    [false, true].map((git) => ({
      name: `${cache} cache, ${policy} policy, ${git ? "Git" : "no Git"}`,
      cache,
      policy,
      git,
    })),
  ),
);

async function createProject(files: Record<string, string>, git = false): Promise<string> {
  const root = await roots.create("cg-config-freshness-");
  await writeFiles(root, files);
  if (git) {
    runGit(root, ["init", "-q"]);
    runGit(root, ["config", "user.email", "tests@example.com"]);
    runGit(root, ["config", "user.name", "Tests"]);
    runGit(root, ["config", "core.autocrlf", "false"]);
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-qm", "base"]);
  }
  return root;
}

/** The project-relative file that the import in `src/client.ts` goes to, or the status of an answer without one. */
async function targetOf(snapshot: AgentProjectSnapshot, root: string): Promise<string> {
  const answer = await goToDefinition(snapshot.index, {
    file: path.join(root, "src", "client.ts"),
    line: 1,
    column: 10,
  });
  return answer.status === "ok" ? normalizePath(path.relative(root, answer.definition.file)) : answer.status;
}

async function expectMatchesCold(root: string, snapshot: AgentProjectSnapshot): Promise<void> {
  const cold = await coldSnapshot(root);
  expect(await targetOf(snapshot, root)).toBe(await targetOf(cold, root));
  expect(bindings(snapshot.index, root)).toEqual(bindings(cold.index, root));
  expect(detailedEdges(root, snapshot.symbolGraph, "calls")).toEqual(detailedEdges(root, cold.symbolGraph, "calls"));
}

/** What a watcher event does: the freshness check that follows it, and the invalidation that a `check` policy leaves. */
async function scanAfter(session: AgentSession, policy: AgentFreshnessPolicy) {
  session.markChanged?.();
  const result = await session.checkFreshness?.();
  if (policy === "check" && result?.state === "stale") session.invalidate();
  return result;
}

/**
 * What a refresh names: the last two segments of each changed file, so that a root spelled another way (a Windows
 * short name) does not matter. Undefined when the check did not refresh.
 */
function refreshedFiles(result: Awaited<ReturnType<typeof scanAfter>>): string[] | undefined {
  if (result?.state !== "refreshed") return undefined;
  return result.changedFiles.map((file) => normalizePath(file).split("/").slice(-2).join("/"));
}

async function follow(
  session: AgentSession,
  policy: AgentFreshnessPolicy,
  change: () => Promise<void>,
): Promise<AgentProjectSnapshot> {
  await change();
  const result = await scanAfter(session, policy);
  expect(result?.state).toBeDefined();
  expect(result?.state).not.toBe("fresh");
  return await session.loadProject();
}

describe("a session whose TypeScript config extends a package", () => {
  it.each(SESSION_CASES)("follows a target that is deleted and put back ($name)", async (setup) => {
    const root = await createProject(
      { ...SOURCES, ...PACKAGE_FILES, [PACKAGE_BASE]: aliasConfig("../../..", "one") },
      setup.git,
    );
    const session = createAgentSession({
      root,
      buildOptions: { ...SETTINGS, cache: setup.cache },
      freshness: { policy: setup.policy },
    });
    try {
      expect(await targetOf(await session.loadProject(), root)).toBe("one/worker.ts");

      const deleted = await follow(session, setup.policy, () => fsp.rm(path.join(root, PACKAGE_BASE)));
      await expectMatchesCold(root, deleted);

      const restored = await follow(session, setup.policy, () =>
        writeFiles(root, { [PACKAGE_BASE]: aliasConfig("../../..", "one") }),
      );
      expect(await targetOf(restored, root)).toBe("one/worker.ts");
      await expectMatchesCold(root, restored);
    } finally {
      session.invalidate();
    }
  });

  it.each(SESSION_CASES)("follows a target that is installed after the session started ($name)", async (setup) => {
    const root = await createProject({ ...SOURCES, ...PACKAGE_FILES }, setup.git);
    const session = createAgentSession({
      root,
      buildOptions: { ...SETTINGS, cache: setup.cache },
      freshness: { policy: setup.policy },
    });
    try {
      expect(await targetOf(await session.loadProject(), root)).toBe("not_found");

      const installed = await follow(session, setup.policy, () =>
        writeFiles(root, { [PACKAGE_BASE]: aliasConfig("../../..", "one") }),
      );
      expect(await targetOf(installed, root)).toBe("one/worker.ts");
      await expectMatchesCold(root, installed);

      const edited = await follow(session, setup.policy, () =>
        writeFiles(root, { [PACKAGE_BASE]: aliasConfig("../../..", "second") }),
      );
      expect(await targetOf(edited, root)).toBe("second/worker.ts");
      await expectMatchesCold(root, edited);
    } finally {
      session.invalidate();
    }
  });
});

describe("a session counts the changed config files that it refreshes for", () => {
  const LOCAL_FILES: Record<string, string> = {
    ...SOURCES,
    "tsconfig.json": json({ extends: "./configs/base.json" }),
    "configs/base.json": aliasConfig("..", "one"),
  };

  function open(root: string, limits: { maxAutoRefreshFiles?: number; maxAutoRefreshBytes?: number }): AgentSession {
    return createAgentSession({
      root,
      buildOptions: { ...SETTINGS, cache: "disk" },
      freshness: { policy: "auto", ...limits },
    });
  }

  it("counts a config that it reads under another spelling of its name once", async () => {
    const root = await createProject({
      ...SOURCES,
      "tsconfig.json": json({ extends: "./configs/TSCONFIG.json" }),
      "configs/tsconfig.json": aliasConfig("..", "one"),
    });
    if (!(await fileSystemIgnoresCase(root))) return;
    const session = open(root, { maxAutoRefreshFiles: 1 });
    try {
      expect(await targetOf(await session.loadProject(), root)).toBe("one/worker.ts");
      await writeFiles(root, { "configs/tsconfig.json": aliasConfig("..", "second") });
      const result = await scanAfter(session, "auto");
      expect(refreshedFiles(result)).toEqual(["configs/tsconfig.json"]);
      const edited = await session.loadProject();
      expect(await targetOf(edited, root)).toBe("second/worker.ts");
      await expectMatchesCold(root, edited);
    } finally {
      session.invalidate();
    }
  });

  it.each([
    { name: "files", limits: { maxAutoRefreshFiles: 1 } },
    { name: "bytes", limits: { maxAutoRefreshBytes: Buffer.byteLength(aliasConfig("..", "one")) } },
  ])("counts a config that appears, and that discovery lists, once against the limit of $name", async (setup) => {
    const root = await createProject({ ...SOURCES, "tsconfig.json": json({ extends: "./settings/tsconfig.json" }) });
    const session = open(root, setup.limits);
    try {
      expect(await targetOf(await session.loadProject(), root)).toBe("not_found");
      await writeFiles(root, { "settings/tsconfig.json": aliasConfig("..", "one") });
      const result = await scanAfter(session, "auto");
      expect(refreshedFiles(result)).toEqual(["settings/tsconfig.json"]);
      const created = await session.loadProject();
      expect(await targetOf(created, root)).toBe("one/worker.ts");
      await expectMatchesCold(root, created);
    } finally {
      session.invalidate();
    }
  });

  describe("against the byte limit", () => {
    const LIMIT = 200;
    const SMALL = aliasConfig("..", "second");
    const LARGE = `// ${"x".repeat(2 * LIMIT)}\n${SMALL}`;
    const OVER_THE_LIMIT = { state: "stale", reason: `changed byte count exceeds ${LIMIT}` };

    it("refreshes for an edit of an extended config that stays within it", async () => {
      const root = await createProject(LOCAL_FILES);
      const session = open(root, { maxAutoRefreshBytes: LIMIT });
      try {
        await session.loadProject();
        await writeFiles(root, { "configs/base.json": SMALL });
        expect(refreshedFiles(await scanAfter(session, "auto"))).toEqual(["configs/base.json"]);
        const edited = await session.loadProject();
        expect(await targetOf(edited, root)).toBe("second/worker.ts");
        await expectMatchesCold(root, edited);
      } finally {
        session.invalidate();
      }
    });

    it("leaves a refresh to the caller for an edit of an extended config above it", async () => {
      const root = await createProject(LOCAL_FILES);
      const session = open(root, { maxAutoRefreshBytes: LIMIT });
      try {
        await session.loadProject();
        await writeFiles(root, { "configs/base.json": LARGE });
        expect(await scanAfter(session, "auto")).toMatchObject(OVER_THE_LIMIT);
        expect(await targetOf(await session.loadProject(), root)).toBe("one/worker.ts");
        session.invalidate();
        const edited = await session.loadProject();
        expect(await targetOf(edited, root)).toBe("second/worker.ts");
        await expectMatchesCold(root, edited);
      } finally {
        session.invalidate();
      }
    });

    it("counts the size that an extended config had when it is deleted", async () => {
      const root = await createProject({
        ...LOCAL_FILES,
        "configs/base.json": `// ${"x".repeat(2 * LIMIT)}\n${aliasConfig("..", "one")}`,
      });
      const session = open(root, { maxAutoRefreshBytes: LIMIT });
      try {
        await session.loadProject();
        await fsp.rm(path.join(root, "configs/base.json"));
        expect(await scanAfter(session, "auto")).toMatchObject(OVER_THE_LIMIT);
      } finally {
        session.invalidate();
      }
    });

    it("counts the size that an extended config has when it appears", async () => {
      const root = await createProject({ ...SOURCES, "tsconfig.json": json({ extends: "./configs/base.json" }) });
      const session = open(root, { maxAutoRefreshBytes: LIMIT });
      try {
        await session.loadProject();
        await writeFiles(root, { "configs/base.json": LARGE });
        expect(await scanAfter(session, "auto")).toMatchObject(OVER_THE_LIMIT);
      } finally {
        session.invalidate();
      }
    });
  });
});
