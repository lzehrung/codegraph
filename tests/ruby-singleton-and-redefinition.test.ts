import os from "node:os";
import path from "node:path";
import fsp from "node:fs/promises";
import { expect, it } from "vitest";
import { buildProjectIndex, findReferences, goToDefinition } from "../src/index.js";
import type { ProjectIndex } from "../src/index.js";
import { createAgentSession } from "../src/agent/session.js";
import { previewRenameWithSession } from "../src/agent/rename-preview.js";
import { referenceDoubtSite } from "./helpers/coverage-witness.js";

const options = { cache: "off" as const, threads: 1, useNativeWorkers: false };
const MAIN = "fixture.rb";

type Fixture = {
  root: string;
  file: string;
  source: string;
  index: ProjectIndex;
  /** The 1-based position of the `occurrence`th `token` on `line` of the file `name` (default `fixture.rb`). */
  at(line: number, token: string, occurrence?: number, name?: string): { file: string; line: number; column: number };
  /** The line `goToDefinition` answers at a token, or `not_found`. */
  gotoLine(line: number, token: string, occurrence?: number): Promise<number | "not_found">;
  /** The `file:line` `goToDefinition` answers at a token, or `not_found`. */
  gotoSite(line: number, token: string, occurrence?: number): Promise<string>;
  /** Reference lines and coverage of the declaration at a token of the file `name`. */
  references(
    line: number,
    token: string,
    name?: string,
  ): Promise<{ lines: number[]; coverage: string; doubt?: string }>;
  /** Whether the rename preview at a token of the file `name` is safe, and the lines it edits. */
  rename(line: number, token: string, name?: string): Promise<{ safe: boolean; lines: number[]; doubt?: string }>;
};

// Every fixture below is a complete Ruby program run from `fixture.rb`; the comment beside each records its Ruby 3.3
// output.
async function withFixture(
  source: string,
  run: (fixture: Fixture) => Promise<void>,
  otherFiles: Readonly<Record<string, string>> = {},
): Promise<void> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ruby-singleton-redefinition-"));
  const file = path.join(root, MAIN);
  const files: Readonly<Record<string, string>> = { ...otherFiles, [MAIN]: source };
  try {
    for (const [name, text] of Object.entries(files)) await fsp.writeFile(path.join(root, name), text);
    const index = await buildProjectIndex(root, options);
    const at = (line: number, token: string, occurrence = 1, name = MAIN) => {
      const text = files[name];
      if (text === undefined) throw new Error(`No fixture file ${name}`);
      const lineText = text.split("\n")[line - 1] ?? "";
      let column = -1;
      for (let found = 0; found < occurrence; found += 1) column = lineText.indexOf(token, column + 1);
      if (column < 0) throw new Error(`No ${token} #${occurrence} on ${name}:${line}`);
      return { file: path.join(root, name), line, column: column + 1 };
    };
    await run({
      root,
      file,
      source,
      index,
      at,
      async gotoLine(line, token, occurrence) {
        const answer = await goToDefinition(index, at(line, token, occurrence));
        return answer.status === "ok" ? answer.definition.range.start.line : "not_found";
      },
      async gotoSite(line, token, occurrence) {
        const answer = await goToDefinition(index, at(line, token, occurrence));
        if (answer.status !== "ok") return "not_found";
        return `${path.basename(answer.definition.file)}:${answer.definition.range.start.line}`;
      },
      async references(line, token, name) {
        const refs = await findReferences(index, at(line, token, 1, name));
        if (refs.status !== "ok") throw new Error(`No references at ${name ?? MAIN}:${line}:${token}`);
        const doubt = referenceDoubtSite(refs.referenceCoverage, root);
        return {
          lines: refs.references.map((ref) => ref.range.start.line),
          coverage: refs.referenceCoverage.state,
          ...(doubt && { doubt }),
        };
      },
      async rename(line, token, name = MAIN) {
        const preview = await previewRenameWithSession(
          createAgentSession({ root, useConfig: false, buildOptions: options }),
          { root, handle: `${name}:${line}:${at(line, token, 1, name).column}`, newName: "renamed" },
        );
        const site = preview.unsafeSites.find(({ reason }) => reason === "unaccounted_occurrence");
        const doubt =
          site && `${site.location.file}:${site.location.range.start.line}:${site.location.range.start.column}`;
        return {
          safe: preview.safe,
          lines: preview.edits.map((edit) => edit.range.start.line),
          ...(doubt && { doubt }),
        };
      },
    });
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

it("never resolves a member call on another constant to the enclosing module's singleton method", async () => {
  // Ruby 3.3: [:no_method, :example]
  const source = [
    "module Example",
    "  def self.calc; :example; end",
    "  def self.run; [(Other.calc rescue :no_method), calc]; end",
    "  module Other",
    "  end",
    "end",
    "p Example.run",
  ].join("\n");
  await withFixture(source, async (fixture) => {
    expect(await fixture.gotoLine(3, "calc", 1)).toBe("not_found");
    expect(await fixture.gotoLine(3, "calc", 2)).toBe(2);
  });
});

it("keeps both definitions partial where a method-body call may run between them", async () => {
  // Ruby 3.3: 1, 2
  const source = ["def calc; 1; end", "def run; calc; end", "p run", "def calc; 2; end", "p run"].join("\n");
  await withFixture(source, async (fixture) => {
    expect(await fixture.gotoLine(1, "calc")).toBe(1);
    expect(await fixture.gotoLine(4, "calc")).toBe(4);
    expect((await fixture.references(1, "calc")).coverage).toBe("partial");
    expect((await fixture.rename(1, "calc")).safe).toBe(false);
    expect((await fixture.references(4, "calc")).coverage).toBe("partial");
    expect((await fixture.rename(4, "calc")).safe).toBe(false);
  });
});

it("keeps both levels open in modules that use module_function", async () => {
  // Ruby 3.3: [:h, :a]
  const source = [
    "module Tools",
    "  def helper; :h; end",
    "  def self.run; helper; end",
    "end",
    "module Tools",
    "  module_function :helper",
    "end",
    "module Later",
    "  module_function",
    "  def assist; :a; end",
    "  def self.run; assist; end",
    "end",
    "p [Tools.run, Later.run]",
  ].join("\n");
  await withFixture(source, async (fixture) => {
    expect(await fixture.gotoLine(3, "helper")).toBe(2);
    expect(await fixture.gotoLine(11, "assist")).toBe(10);
    // `module_function :helper` in the reopened body names the method the first body declares.
    expect((await fixture.references(2, "helper")).lines).toEqual([2, 3, 6]);
    expect(await fixture.references(10, "assist")).toEqual({ lines: [10, 11], coverage: "complete" });
  });
});
