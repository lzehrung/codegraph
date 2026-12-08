import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import { buildProjectIndex, buildProjectIndexIncremental, type ProjectIndex } from "../src/index.js";
import * as incrementalPlan from "../src/indexer/incremental-plan.js";
import { normalizePath } from "../src/util/paths.js";
import { createTempRootRegistry, fileSystemIgnoresCase } from "./helpers/filesystem.js";
import {
  bindings,
  coldSnapshot,
  edges,
  moveFile,
  probeAnswers,
  writeFiles,
  type ProbeSites,
  type ProbedAnswers,
} from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  vi.restoreAllMocks();
  await roots.cleanup();
});

const SETTINGS = { threads: 1, logLevel: "silent" } as const;

const FILES = {
  "package.json": `${JSON.stringify({ name: "case", type: "module" })}\n`,
  "src/Util.ts": "export function casey(): number {\n  return 1;\n}\n",
  "src/case-user.ts": 'import { casey } from "./Util";\n\nexport function useCasey(): number {\n  return casey();\n}\n',
  "src/other.ts": "export function other(): number {\n  return 2;\n}\n",
  "src/other-user.ts":
    'import { other } from "./other";\n\nexport function useOther(): number {\n  return other();\n}\n',
};

type RenameCase = {
  name: string;
  renames: ReadonlyArray<readonly [from: string, to: string]>;
  edits: Record<string, string>;
};

const CASES: readonly RenameCase[] = [
  { name: "a case-only rename", renames: [["src/Util.ts", "src/util.ts"]], edits: {} },
  { name: "a case-only rename of another file", renames: [["src/other.ts", "src/Other.ts"]], edits: {} },
  {
    name: "a case-only rename with an edit",
    renames: [["src/Util.ts", "src/UTIL.ts"]],
    edits: { "src/UTIL.ts": "export function casey(): number {\n  return 3;\n}\n" },
  },
  { name: "a rename to another name", renames: [["src/other.ts", "src/other2.ts"]], edits: {} },
];

function spellings(root: string, index: ProjectIndex): string[] {
  return [...index.byFile.values()].map((mod) => normalizePath(path.relative(root, mod.file))).sort();
}

describe("an agent session with a disk cache and no Git", () => {
  it.each(CASES)("indexes the file spellings the file system has after $name, like a cold build", async (change) => {
    const root = await roots.create("cg-case-rename-session-");
    if (!(await fileSystemIgnoresCase(root))) return;
    await writeFiles(root, FILES);
    const session = createAgentSession({
      root,
      buildOptions: { ...SETTINGS, cache: "disk" },
      freshness: { policy: "auto" },
    });
    try {
      await session.loadProject();
      for (const [from, to] of change.renames) await moveFile(root, from, to);
      await writeFiles(root, change.edits);
      session.markChanged?.();
      const result = await session.checkFreshness?.();
      expect(result?.state).toBeDefined();
      expect(result?.state).not.toBe("fresh");
      const snapshot = await session.loadProject();
      const cold = await buildProjectIndex(root, { ...SETTINGS, cache: "off" });
      expect(spellings(root, snapshot.index)).toEqual(spellings(root, cold));
      expect(bindings(snapshot.index, root)).toEqual(bindings(cold, root));
      expect(edges(snapshot.index, root)).toEqual(edges(cold, root));
    } finally {
      session.invalidate();
    }
  });

  const CONSUMER_PROBE: ProbeSites = {
    uses: [
      { file: "src/case-user.ts", line: 1, token: "casey" },
      { file: "src/case-user.ts", line: 4, token: "casey" },
    ],
    declarations: [
      { file: "src/util.ts", line: 1, token: "casey" },
      { file: "decoy/Util.ts", line: 1, token: "casey" },
    ],
    rename: true,
  };

  /** What every consumer answers when the declaration is spelled `src/<spelling>`; the decoy keeps its own caller. */
  function consumerAnswers(spelling: string): ProbedAnswers {
    const declaration = `src/${spelling}:1:17`;
    const own = ["src/case-user.ts:1:10", "src/case-user.ts:4:10", declaration].sort();
    const decoy = ["decoy/Util.ts:1:17", "decoy/caller.ts:1:10", "decoy/caller.ts:4:10"];
    return {
      gotos: [declaration, declaration],
      references: [own, decoy].map((sites) => ({ coverage: "complete", sites })),
      calls: [
        "decoy/caller.ts:callDecoy -> decoy/Util.ts:casey @decoy/caller.ts:4:10",
        "src/other-user.ts:useOther -> src/other.ts:other @src/other-user.ts:4:10",
        `src/case-user.ts:useCasey -> src/${spelling}:casey @src/case-user.ts:4:10`,
      ].sort(),
      renames: [own, decoy].map((sites) => ({ safe: true, sites })),
    };
  }

  it("answers navigation, references, call edges and renames with the spelling the file system has, and spells it back", async () => {
    const root = await roots.create("cg-case-rename-consumers-");
    if (!(await fileSystemIgnoresCase(root))) return;
    await writeFiles(root, {
      ...FILES,
      "decoy/Util.ts": "export function casey(): number {\n  return 9;\n}\n",
      "decoy/caller.ts":
        'import { casey } from "./Util";\n\nexport function callDecoy(): number {\n  return casey();\n}\n',
    });
    const session = createAgentSession({
      root,
      buildOptions: { ...SETTINGS, cache: "disk" },
      freshness: { policy: "auto" },
    });
    const expectSpelling = async (spelling: string): Promise<void> => {
      const answers = await probeAnswers(root, await session.loadProject(), CONSUMER_PROBE);
      expect(answers).toEqual(consumerAnswers(spelling));
      expect(answers).toEqual(await probeAnswers(root, await coldSnapshot(root), CONSUMER_PROBE));
    };
    try {
      await expectSpelling("Util.ts");
      for (const [from, to] of [
        ["src/Util.ts", "src/util.ts"],
        ["src/util.ts", "src/Util.ts"],
      ] as const) {
        await moveFile(root, from, to);
        session.markChanged?.();
        expect((await session.checkFreshness?.())?.state).not.toBe("fresh");
        await expectSpelling(path.basename(to));
      }
    } finally {
      session.invalidate();
    }
  });
});

describe("an incremental update of a declared project scope without Git", () => {
  const OPTIONS = { ...SETTINGS, cache: "disk", filesAreProjectScope: true } as const;
  const SCOPE = ["src/Util.ts", "src/case-user.ts", "src/other.ts", "src/other-user.ts"];

  it("settles the file spellings only when the scope spells a tracked file another way", async () => {
    const root = await roots.create("cg-case-rename-scope-");
    if (!(await fileSystemIgnoresCase(root))) return;
    await writeFiles(root, FILES);
    const scope = (names: readonly string[]): string[] => names.map((name) => path.join(root, name));
    await buildProjectIndexIncremental(root, { ...OPTIONS, files: scope(SCOPE) });

    const settle = vi.spyOn(incrementalPlan, "findRespelledTrackedFiles");
    const unchanged = await buildProjectIndexIncremental(root, { ...OPTIONS, files: scope(SCOPE) });
    expect(settle).not.toHaveBeenCalled();
    expect(spellings(root, unchanged)).toContain("src/Util.ts");

    await moveFile(root, "src/Util.ts", "src/util.ts");
    const renamedScope = SCOPE.map((name) => (name === "src/Util.ts" ? "src/util.ts" : name));
    const renamed = await buildProjectIndexIncremental(root, { ...OPTIONS, files: scope(renamedScope) });
    expect(settle).toHaveBeenCalled();
    const cold = await buildProjectIndex(root, { ...SETTINGS, cache: "off" });
    expect(spellings(root, renamed)).toEqual(spellings(root, cold));
    expect(spellings(root, renamed)).toContain("src/util.ts");
    expect(spellings(root, renamed)).not.toContain("src/Util.ts");
    expect(bindings(renamed, root)).toEqual(bindings(cold, root));
  });
});
