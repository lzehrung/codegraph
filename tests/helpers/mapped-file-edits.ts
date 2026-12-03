import fsp from "node:fs/promises";
import path from "node:path";
import type { Edge } from "../../src/types.js";
import { writeFiles, type ProbedAnswers, type ProbeSites } from "./warm-builds.js";

/** The extension that these fixtures map to TypeScript. */
export const MAPPED_EXTENSIONS = { ".custom": "ts" };

/** An untracked file with a mapped extension that an update has indexed, and an edit to it. */
export type MappedEdit = {
  name: string;
  /** The files that a repository commits: the untracked file comes after them. */
  committed: Readonly<Record<string, string>>;
  /** The untracked file, as the index first holds it (`before`) and as the edit leaves it (`after`). */
  file: string;
  before: string;
  after: string;
  /** Whether the edit leaves the size of the file as it was, so that only its mtime tells an update that it changed. */
  keepsSize: boolean;
  /** What consumers are asked about once the file is edited. */
  sites: ProbeSites;
  /** What every consumer answers once the file is edited, as a cold build of the tree answers it. */
  expected: ProbedAnswers;
  /** The edges of `file` that the edit moves. */
  removed: readonly Edge[];
  added: readonly Edge[];
};

const fileEdge = (from: string, to: string, raw: string): Edge => ({ from, to: { type: "file", path: to }, raw });

/** The mtimes, in seconds, that `file` holds before an edit and after it. They never depend on the clock or its grain. */
const MTIME_SECONDS = { before: 1750000000, after: 1760000000 } as const;

/** Writes `file` as it is `before` the edit or `after` it, with the mtime that stage holds. */
export async function writeMappedFile(
  root: string,
  edit: MappedEdit,
  stage: keyof typeof MTIME_SECONDS,
): Promise<void> {
  await writeFiles(root, { [edit.file]: edit[stage] });
  await fsp.utimes(path.join(root, edit.file), MTIME_SECONDS[stage], MTIME_SECONDS[stage]);
}

/**
 * Edits that a stale index answers wrongly in every consumer: an import that moves to a file declaring the same name, a
 * declaration that moves down the file while its import changes, and a re-export in a barrel that moves to another file
 * without a change of size. The barrel's alias has a call and a use that is no call, which the detailed `uses` edges
 * answer separately. A same-named declaration that no edit touches is the control in each.
 */
export const MAPPED_EDITS: readonly MappedEdit[] = [
  {
    name: "an import that moves to another file",
    committed: {
      "api.ts": "export function area() { return 1; }\n",
      "decoy.ts": "export function area() { return 2; }\n",
      "neighbor.ts": 'import { area } from "./decoy";\nexport function neighbor() { return area(); }\n',
    },
    file: "dynamic/caller.custom",
    before: 'import { area as calc } from "../api";\nexport function probe() { return calc() + calc(); }\n',
    after: 'import { area as calc } from "../decoy";\nexport function probe() { return calc() + calc(); }\n',
    keepsSize: false,
    sites: {
      uses: [
        { file: "dynamic/caller.custom", line: 2, token: "calc" },
        { file: "dynamic/caller.custom", line: 2, token: "calc", occurrence: 2 },
        { file: "neighbor.ts", line: 2, token: "area" },
      ],
      declarations: [
        { file: "api.ts", line: 1, token: "area" },
        { file: "decoy.ts", line: 1, token: "area" },
      ],
      rename: true,
    },
    expected: {
      gotos: ["decoy.ts:1:17", "decoy.ts:1:17", "decoy.ts:1:17"],
      references: [
        { coverage: "complete", sites: ["api.ts:1:17"] },
        {
          coverage: "complete",
          sites: [
            "decoy.ts:1:17",
            "dynamic/caller.custom:1:10",
            "dynamic/caller.custom:1:18",
            "dynamic/caller.custom:2:34",
            "dynamic/caller.custom:2:43",
            "neighbor.ts:1:10",
            "neighbor.ts:2:37",
          ],
        },
      ],
      calls: [
        "dynamic/caller.custom:probe -> decoy.ts:area @dynamic/caller.custom:2:34",
        "dynamic/caller.custom:probe -> decoy.ts:area @dynamic/caller.custom:2:43",
        "neighbor.ts:neighbor -> decoy.ts:area @neighbor.ts:2:37",
      ],
      renames: [
        { safe: true, sites: ["api.ts:1:17"] },
        {
          safe: true,
          sites: ["decoy.ts:1:17", "dynamic/caller.custom:1:10", "neighbor.ts:1:10", "neighbor.ts:2:37"],
        },
      ],
    },
    removed: [fileEdge("dynamic/caller.custom", "api.ts", "../api")],
    added: [fileEdge("dynamic/caller.custom", "decoy.ts", "../decoy")],
  },
  {
    name: "a declaration that moves while its import changes",
    committed: {
      "entry.ts": 'import { area } from "./dynamic/target.custom";\nexport const entry = area() + area();\n',
      "dep-a.ts": "export function runA() { return 1; }\n",
      "dep-b.ts": "export function runB() { return 2; }\n",
      "other.ts": "export function area() { return 3; }\n",
      "neighbor.ts": 'import { area } from "./other";\nexport function neighbor() { return area(); }\n',
    },
    file: "dynamic/target.custom",
    before: 'import { runA } from "../dep-a";\nexport function area() { return runA(); }\n',
    after:
      'import { runB } from "../dep-b";\n// The declaration moves down two lines.\n\nexport function area() { return runB(); }\n',
    keepsSize: false,
    sites: {
      uses: [
        { file: "entry.ts", line: 2, token: "area" },
        { file: "entry.ts", line: 2, token: "area", occurrence: 2 },
        { file: "neighbor.ts", line: 2, token: "area" },
      ],
      declarations: [
        { file: "dynamic/target.custom", line: 4, token: "area" },
        { file: "other.ts", line: 1, token: "area" },
      ],
      rename: true,
    },
    expected: {
      gotos: ["dynamic/target.custom:4:17", "dynamic/target.custom:4:17", "other.ts:1:17"],
      references: [
        {
          coverage: "complete",
          sites: ["dynamic/target.custom:4:17", "entry.ts:1:10", "entry.ts:2:22", "entry.ts:2:31"],
        },
        { coverage: "complete", sites: ["neighbor.ts:1:10", "neighbor.ts:2:37", "other.ts:1:17"] },
      ],
      calls: [
        "dynamic/target.custom:area -> dep-b.ts:runB @dynamic/target.custom:4:33",
        "neighbor.ts:neighbor -> other.ts:area @neighbor.ts:2:37",
      ],
      renames: [
        { safe: true, sites: ["dynamic/target.custom:4:17", "entry.ts:1:10", "entry.ts:2:22", "entry.ts:2:31"] },
        { safe: true, sites: ["neighbor.ts:1:10", "neighbor.ts:2:37", "other.ts:1:17"] },
      ],
    },
    removed: [fileEdge("dynamic/target.custom", "dep-a.ts", "../dep-a")],
    added: [fileEdge("dynamic/target.custom", "dep-b.ts", "../dep-b")],
  },
  {
    name: "a re-export in a barrel that moves to another file without a change of size",
    committed: {
      "api.ts": "export function area() { return 1; }\n",
      "alt.ts": "export function area() { return 3; }\n",
      "decoy.ts": "export function area() { return 2; }\n",
      "near.ts": 'import { area } from "./decoy";\nexport function near() { return area(); }\n',
      "main.ts":
        'import { area as calc } from "./dynamic/barrel.custom";\nexport function probe() { return calc() + calc(); }\nexport function pass() { return calc; }\n',
    },
    file: "dynamic/barrel.custom",
    before: 'export { area } from "../api";\n',
    after: 'export { area } from "../alt";\n',
    keepsSize: true,
    sites: {
      uses: [
        { file: "main.ts", line: 2, token: "calc" },
        { file: "main.ts", line: 2, token: "calc", occurrence: 2 },
        { file: "main.ts", line: 3, token: "calc" },
        { file: "near.ts", line: 2, token: "area" },
      ],
      declarations: [
        { file: "api.ts", line: 1, token: "area" },
        { file: "alt.ts", line: 1, token: "area" },
        { file: "decoy.ts", line: 1, token: "area" },
      ],
      rename: true,
      detail: true,
    },
    expected: {
      gotos: ["alt.ts:1:17", "alt.ts:1:17", "alt.ts:1:17", "decoy.ts:1:17"],
      references: [
        { coverage: "complete", sites: ["api.ts:1:17"] },
        {
          coverage: "complete",
          sites: [
            "alt.ts:1:17",
            "dynamic/barrel.custom:1:10",
            "main.ts:1:10",
            "main.ts:1:18",
            "main.ts:2:34",
            "main.ts:2:43",
            "main.ts:3:33",
          ],
        },
        { coverage: "complete", sites: ["decoy.ts:1:17", "near.ts:1:10", "near.ts:2:33"] },
      ],
      calls: [
        "main.ts:probe -> alt.ts:area @main.ts:2:34",
        "main.ts:probe -> alt.ts:area @main.ts:2:43",
        "near.ts:near -> decoy.ts:area @near.ts:2:33",
      ],
      // A `uses` edge names no site: the use that is no call, then the callers of the alias and the decoy.
      uses: ["main.ts:pass -> alt.ts:area @", "main.ts:probe -> alt.ts:area @", "near.ts:near -> decoy.ts:area @"],
      renames: [
        { safe: true, sites: ["api.ts:1:17"], warnings: [] },
        { safe: true, sites: ["alt.ts:1:17", "dynamic/barrel.custom:1:10", "main.ts:1:10"], warnings: [] },
        { safe: true, sites: ["decoy.ts:1:17", "near.ts:1:10", "near.ts:2:33"], warnings: [] },
      ],
    },
    removed: [fileEdge("dynamic/barrel.custom", "api.ts", "../api")],
    added: [fileEdge("dynamic/barrel.custom", "alt.ts", "../alt")],
  },
];
