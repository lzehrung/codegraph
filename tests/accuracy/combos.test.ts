/**
 * Small programs that combine the forms of giving a name away, taking it and passing it on. No rename that the engine calls
 * safe may change what a program prints. Node runs the JavaScript ones here; for Go and Python, `scripts/accuracy/combos` has
 * run every program of the sample after each rename, and stored which ones still print the same.
 */
import { describe, expect, it, vi } from "vitest";
import { safeRenames } from "../../scripts/accuracy/combos/ask.mjs";
import { digestOf, judge, LANGUAGES, readSample, runningPrograms } from "../../scripts/accuracy/combos/combos.mjs";
import { requireEngineReport } from "../../scripts/conform/engine-evidence.mjs";
import { previewRenameInSnapshot } from "../../src/agent/rename-preview.js";
import { summarizeAnalysis } from "../../src/analysis-summary.js";
import { loadedEngineAddon } from "../../src/engine/selection.js";
import * as api from "../../src/index.js";
import { ensureParsedContextForIndex } from "../../src/indexer/parsed-cache.js";
import type { ProjectIndex } from "../../src/indexer/types.js";

type Program = { id: string; files: Record<string, string>; names: string[]; runner?: string; prints?: string };
type Judged = Program & { before: string };

const sample = readSample();
const engine = {
  ...api,
  ensureParsedContextForIndex,
  previewRenameInSnapshot,
  summarizeAnalysis,
  checkEngine(index: ProjectIndex, _files: string[], context: string) {
    requireEngineReport(index.buildReport, loadedEngineAddon(), "rust", context);
  },
};

async function ask(programs: Program[]) {
  const answers = [];
  for (const program of programs) answers.push(await safeRenames(engine, program));
  return answers;
}

/** The files after a rename that nobody has proven count as another program. */
async function proven(programs: Judged[]) {
  return programs.map(({ id, files, before }) =>
    sample.proven[id].split(" ").includes(digestOf(files)) ? before : undefined,
  );
}

const UNPROVEN = "For a new offer in Go or Python run: node scripts/accuracy/combos/combos.mjs dist <report> --sample";

describe("every combination of forms", { timeout: 120_000 }, () => {
  it.each([
    ["javascript", LANGUAGES.javascript.run],
    ["go", proven],
    ["python", proven],
  ] as const)("offers no rename that changes a %s program", async (language, run) => {
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    vi.stubEnv("CODEGRAPH_RUST_PYTHON", "1");
    const wanted = new Set<string>(sample[language]);
    const all: (Program | undefined)[] = [...LANGUAGES[language].programs()];
    const chosen = all.filter((program) => program !== undefined).filter(({ id }) => wanted.has(id));
    expect(chosen).toHaveLength(wanted.size);
    const programs: Judged[] = chosen.map((program) => ({ ...program, before: program.prints ?? "the same" }));
    const { asked, right, wrong } = await judge(ask, programs, run);
    expect(wrong, UNPROVEN).toEqual([]);
    // Refusing everything is no way out.
    expect(right.length / asked).toBeGreaterThan(0.3);
  });

  it("refuses a rename through a field supplied only by a subclass", async () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const program = {
      id: "subclass supplies field to an EventEmitter method",
      files: {
        "main.js": `const { EventEmitter } = require("node:events");
const Store = require("./store");
class Queue extends EventEmitter { go() { return this.store.add(1); } }
class Low extends Queue { constructor() { super(); this.store = new Store(); } }
console.log(new Low().go());
`,
        "store.js": "module.exports = class Store { add(job) { return job + 1; } };\n",
      },
      entry: { file: "main.js", runAs: "main.js" },
      names: ["enqueue"],
    };
    const run = LANGUAGES.javascript.run;
    const programs: Judged[] = await runningPrograms({ programs: () => [program], run });
    expect(programs.map(({ before }) => before)).toEqual(["2"]);
    const { right, wrong } = await judge(ask, programs, run);
    expect(wrong).toEqual([]);
    expect(right).toContainEqual(expect.objectContaining({ name: "Queue", next: "enqueue" }));
  });
});
