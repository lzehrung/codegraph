import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAgentSession,
  type AgentFreshnessPolicy,
  type AgentProjectSnapshot,
  type AgentSession,
} from "../src/agent/session.js";
import {
  ALIAS_CLIENT,
  ALIAS_SOURCES,
  aliasConfig,
  expectAliasAnswers,
  expectReadSet,
  json,
  type AliasCheck,
  type AliasTarget,
} from "./helpers/config-consumers.js";
import type { ProgressUpdate } from "../src/types.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";
import { writeFiles } from "./helpers/warm-builds.js";

// The config files that a session's resolution read decide what an alias goes to, whichever directory they are in and
// whether or not discovery lists them. Each case follows one such file through a change that a session must notice, and
// holds the live session, and a session that opens the same disk cache afterwards, to the answers of a cold build.

const roots = createTempRootRegistry();

afterEach(async () => {
  await roots.cleanup();
});

const SETTINGS = { threads: 1, logLevel: "silent" } as const;

type SessionCase = { name: string; cache: "disk" | "memory"; policy: AgentFreshnessPolicy; git: boolean };

const SESSION_CASES: readonly SessionCase[] = [
  ...(["auto", "check"] as const).flatMap((policy) =>
    [false, true].map((git) => ({
      name: `disk cache, ${policy} policy, ${git ? "Git" : "no Git"}`,
      cache: "disk" as const,
      policy,
      git,
    })),
  ),
  ...(["auto", "check"] as const).map((policy) => ({
    name: `memory cache, ${policy} policy, no Git`,
    cache: "memory" as const,
    policy,
    git: false,
  })),
];

async function createProject(files: Record<string, string>, git: boolean): Promise<string> {
  const root = await roots.create("cg-config-inputs-");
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

function openSession(root: string, setup: SessionCase): AgentSession {
  return createAgentSession({
    root,
    buildOptions: { ...SETTINGS, cache: setup.cache },
    freshness: { policy: setup.policy },
  });
}

/** What a watcher event does: the freshness check that follows it, and the invalidation that a `check` policy leaves. */
async function scanAfter(session: AgentSession, policy: AgentFreshnessPolicy) {
  session.markChanged?.();
  const result = await session.checkFreshness?.();
  if (policy === "check" && result?.state === "stale") session.invalidate();
  return result;
}

/** Makes `change`, and loads the snapshot that a session serves once it has noticed. */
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

/** What a second session answers from the disk cache that the first one wrote, as a process that starts later does. */
async function expectReopenedAnswers(
  root: string,
  setup: SessionCase,
  target: AliasTarget,
  check?: AliasCheck,
): Promise<void> {
  if (setup.cache !== "disk") return;
  const reopened = openSession(root, setup);
  try {
    await expectAliasAnswers(root, await reopened.loadProject(), target, check);
  } finally {
    reopened.invalidate();
  }
}

// `src/tsconfig.json` governs `src/` alone, and extends a config that discovery does not list. Until `src/client.ts`
// exists, no file below `src/` has asked for it.
const NESTED_CONFIG_FILES: Record<string, string> = {
  ...ALIAS_SOURCES,
  "tsconfig.json": json({ extends: "./configs/root.json" }),
  "configs/root.json": aliasConfig("..", "one"),
  "src/tsconfig.json": json({ extends: "./settings/base.json" }),
  "src/settings/base.json": aliasConfig("../..", "one"),
};

describe("a session that indexes the first source below a directory", () => {
  it.each(SESSION_CASES)("follows an edit to the config that the new directory extends ($name)", async (setup) => {
    const root = await createProject(NESTED_CONFIG_FILES, setup.git);
    const session = openSession(root, setup);
    try {
      await session.loadProject();

      const added = await follow(session, setup.policy, () => writeFiles(root, { "src/client.ts": ALIAS_CLIENT }));
      await expectAliasAnswers(root, added, "one");

      const edited = await follow(session, setup.policy, () =>
        writeFiles(root, { "src/settings/base.json": aliasConfig("../..", "two") }),
      );
      await expectAliasAnswers(root, edited, "two");
      await expectReopenedAnswers(root, setup, "two");

      const restored = await follow(session, setup.policy, () =>
        writeFiles(root, { "src/settings/base.json": aliasConfig("../..", "one") }),
      );
      await expectAliasAnswers(root, restored, "one");
    } finally {
      session.invalidate();
    }
  });

  it.each(SESSION_CASES)(
    "follows a config that the new directory extends and that is deleted ($name)",
    async (setup) => {
      const root = await createProject(NESTED_CONFIG_FILES, setup.git);
      const session = openSession(root, setup);
      try {
        await session.loadProject();
        await expectAliasAnswers(
          root,
          await follow(session, setup.policy, () => writeFiles(root, { "src/client.ts": ALIAS_CLIENT })),
          "one",
        );

        const deleted = await follow(session, setup.policy, () => fsp.rm(path.join(root, "src/settings/base.json")));
        await expectAliasAnswers(root, deleted, "none");
        await expectReopenedAnswers(root, setup, "none");
      } finally {
        session.invalidate();
      }
    },
  );

  it.each(SESSION_CASES)(
    "follows a config that the new directory extends and that appears later ($name)",
    async (setup) => {
      const withoutBase = Object.fromEntries(
        Object.entries(NESTED_CONFIG_FILES).filter(([name]) => name !== "src/settings/base.json"),
      );
      const root = await createProject(withoutBase, setup.git);
      const session = openSession(root, setup);
      try {
        await session.loadProject();
        await expectAliasAnswers(
          root,
          await follow(session, setup.policy, () => writeFiles(root, { "src/client.ts": ALIAS_CLIENT })),
          "none",
        );

        const created = await follow(session, setup.policy, () =>
          writeFiles(root, { "src/settings/base.json": aliasConfig("../..", "two") }),
        );
        await expectAliasAnswers(root, created, "two");
        await expectReopenedAnswers(root, setup, "two");
      } finally {
        session.invalidate();
      }
    },
  );
});

describe("a session that takes the last source from below a config", () => {
  // `src/client.ts` is the only source below `src/`. Deleting it leaves `src/tsconfig.json`, and the config that this
  // extends, among the configs the session read, which costs a refresh at worst. Every step owes the answers of a cold
  // build, and a read set that holds each config a cold build reads.
  it.each(SESSION_CASES)("answers like a cold build at every step ($name)", async (setup) => {
    const root = await createProject(NESTED_CONFIG_FILES, setup.git);
    const session = openSession(root, setup);
    try {
      const initial = await session.loadProject();
      await expectAliasAnswers(root, initial, "none", { client: null, label: "first load" });
      await expectReadSet(root, initial.index, "equal", "first load");

      const added = await follow(session, setup.policy, () => writeFiles(root, { "src/client.ts": ALIAS_CLIENT }));
      await expectAliasAnswers(root, added, "one", { label: "client added" });
      await expectReadSet(root, added.index, "equal", "client added");

      const edited = await follow(session, setup.policy, () =>
        writeFiles(root, { "src/settings/base.json": aliasConfig("../..", "two") }),
      );
      await expectAliasAnswers(root, edited, "two", { label: "config edited while the client is there" });
      await expectReadSet(root, edited.index, "equal", "config edited while the client is there");

      const deleted = await follow(session, setup.policy, () => fsp.rm(path.join(root, "src/client.ts")));
      await expectAliasAnswers(root, deleted, "none", { client: null, label: "client deleted" });
      await expectReadSet(root, deleted.index, "contains", "client deleted");
      await expectReopenedAnswers(root, setup, "none", { client: null, label: "client deleted, reopened" });

      // The session may or may not still read the config that no surviving file reaches: either way, an edit to it
      // changes no answer, and the client that comes back must find the config as it is now.
      await writeFiles(root, { "src/settings/base.json": aliasConfig("../..", "one") });
      await scanAfter(session, setup.policy);
      const unused = await session.loadProject();
      await expectAliasAnswers(root, unused, "none", {
        client: null,
        label: "config edited while no source is below it",
      });
      await expectReadSet(root, unused.index, "contains", "config edited while no source is below it");

      const restored = await follow(session, setup.policy, () => writeFiles(root, { "src/client.ts": ALIAS_CLIENT }));
      await expectAliasAnswers(root, restored, "one", { label: "client restored" });
      await expectReadSet(root, restored.index, "equal", "client restored");
      await expectReopenedAnswers(root, setup, "one", { label: "client restored, reopened" });
    } finally {
      session.invalidate();
    }
  });
});

describe("a session whose config extends a package", () => {
  const PACKAGE_BASE = "node_modules/@cfg/aliases/base.json";
  const FILES: Record<string, string> = {
    ...ALIAS_SOURCES,
    "src/client.ts": ALIAS_CLIENT,
    "tsconfig.json": json({ extends: "@cfg/aliases/base.json" }),
    "node_modules/@cfg/aliases/package.json": json({ name: "@cfg/aliases", version: "1.0.0" }),
  };

  it.each(SESSION_CASES)("follows a target that appears, is edited, and is deleted ($name)", async (setup) => {
    const root = await createProject(FILES, setup.git);
    const session = openSession(root, setup);
    try {
      await expectAliasAnswers(root, await session.loadProject(), "none");

      const installed = await follow(session, setup.policy, () =>
        writeFiles(root, { [PACKAGE_BASE]: aliasConfig("../../..", "one") }),
      );
      await expectAliasAnswers(root, installed, "one");

      const edited = await follow(session, setup.policy, () =>
        writeFiles(root, { [PACKAGE_BASE]: aliasConfig("../../..", "two") }),
      );
      await expectAliasAnswers(root, edited, "two");
      await expectReopenedAnswers(root, setup, "two");

      const deleted = await follow(session, setup.policy, () => fsp.rm(path.join(root, PACKAGE_BASE)));
      await expectAliasAnswers(root, deleted, "none");
    } finally {
      session.invalidate();
    }
  });
});

describe("a session whose config changes while its index is built", () => {
  const LOCAL_BASE = "configs/base.json";
  const FILES: Record<string, string> = {
    ...ALIAS_SOURCES,
    "src/client.ts": ALIAS_CLIENT,
    "tsconfig.json": json({ extends: "./configs/base.json" }),
    [LOCAL_BASE]: aliasConfig("..", "one"),
  };

  /** A progress listener that runs `change` the first time a build reports progress that `match` accepts. */
  function changeDuring(match: (progress: ProgressUpdate) => boolean, change: () => void) {
    const state = { fired: false };
    const onProgress = (progress: ProgressUpdate): void => {
      if (state.fired || !match(progress)) return;
      state.fired = true;
      change();
    };
    return { state, onProgress };
  }

  // A disk build writes its snapshot, and a memory build finishes its graph, after the configs it resolves with are read.
  const lateInBuild =
    (setup: SessionCase) =>
    (progress: ProgressUpdate): boolean =>
      progress.activity === (setup.cache === "disk" ? "Writing project snapshot" : "Finalizing project graph");
  // An update that serves the project snapshot ends with this report, after it read the configs the snapshot is checked by.
  const checkedIndex = (progress: ProgressUpdate): boolean =>
    progress.mode === "check" && progress.phase === "complete";

  let stampCount = 0;
  /** A write that no earlier stat of the file can match, whatever the resolution of the file system's clock. */
  function writeNow(root: string, file: string, text: string): void {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
    const stamp = new Date(Date.UTC(2031, 0, 1) + (stampCount += 1) * 1000);
    utimesSync(target, stamp, stamp);
  }

  function openWith(root: string, setup: SessionCase, onProgress: (progress: ProgressUpdate) => void): AgentSession {
    return createAgentSession({
      root,
      buildOptions: { ...SETTINGS, cache: setup.cache, onProgress },
      freshness: { policy: setup.policy },
    });
  }

  it.each(SESSION_CASES)(
    "notices an edit to an extended config that lands as the index is written ($name)",
    async (setup) => {
      const root = await createProject(FILES, setup.git);
      const edit = changeDuring(lateInBuild(setup), () => writeNow(root, LOCAL_BASE, aliasConfig("..", "two")));
      const session = openWith(root, setup, edit.onProgress);
      try {
        await session.loadProject();
        expect(edit.state.fired).toBe(true);
        expect((await scanAfter(session, setup.policy))?.state).not.toBe("fresh");
        await expectAliasAnswers(root, await session.loadProject(), "two");
      } finally {
        session.invalidate();
      }
    },
  );

  it.each(SESSION_CASES)(
    "notices a config that was looked for, not found, and created as the index is written ($name)",
    async (setup) => {
      const withoutBase = Object.fromEntries(Object.entries(FILES).filter(([name]) => name !== LOCAL_BASE));
      const root = await createProject(withoutBase, setup.git);
      const create = changeDuring(lateInBuild(setup), () => writeNow(root, LOCAL_BASE, aliasConfig("..", "two")));
      const session = openWith(root, setup, create.onProgress);
      try {
        await session.loadProject();
        expect(create.state.fired).toBe(true);
        expect((await scanAfter(session, setup.policy))?.state).not.toBe("fresh");
        await expectAliasAnswers(root, await session.loadProject(), "two");
      } finally {
        session.invalidate();
      }
    },
  );

  it.each(SESSION_CASES.filter((setup) => setup.cache === "disk"))(
    "notices an edit that lands after a session read its configs and served the project snapshot ($name)",
    async (setup) => {
      for (const target of [LOCAL_BASE, "tsconfig.json"]) {
        const root = await createProject(
          target === LOCAL_BASE ? FILES : { ...FILES, "tsconfig.json": aliasConfig(".", "one"), [LOCAL_BASE]: "{}\n" },
          setup.git,
        );
        const first = openSession(root, setup);
        await first.loadProject();
        first.invalidate();
        const changed = target === LOCAL_BASE ? aliasConfig("..", "two") : aliasConfig(".", "two");
        const edit = changeDuring(checkedIndex, () => writeNow(root, target, changed));
        const session = openWith(root, setup, edit.onProgress);
        try {
          await session.loadProject();
          expect(edit.state.fired).toBe(true);
          expect((await scanAfter(session, setup.policy))?.state).not.toBe("fresh");
          await expectAliasAnswers(root, await session.loadProject(), "two");
        } finally {
          session.invalidate();
        }
      }
    },
  );

  it("is opened by a later session as a cold build of the edited tree would be", async () => {
    const setup: SessionCase = { name: "disk", cache: "disk", policy: "auto", git: false };
    const root = await createProject(FILES, false);
    const edit = changeDuring(lateInBuild(setup), () => writeNow(root, LOCAL_BASE, aliasConfig("..", "two")));
    const writer = openWith(root, setup, edit.onProgress);
    try {
      await writer.loadProject();
      expect(edit.state.fired).toBe(true);
    } finally {
      writer.invalidate();
    }
    const reader = openSession(root, setup);
    try {
      await expectAliasAnswers(root, await reader.loadProject(), "two");
      expect(await reader.checkFreshness?.()).toEqual({ state: "fresh" });
    } finally {
      reader.invalidate();
    }
  });
});
