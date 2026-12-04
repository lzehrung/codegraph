import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import { buildProjectIndex, buildProjectIndexIncremental, type ProjectIndex } from "../src/index.js";
import * as incrementalPlan from "../src/indexer/incremental-plan.js";
import { normalizePath } from "../src/util/paths.js";
import { createTempRootRegistry, fileSystemIgnoresCase } from "./helpers/filesystem.js";
import { bindings, edges, moveFile, writeFiles } from "./helpers/warm-builds.js";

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
