import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect } from "vitest";
import { createAgentSession } from "../../src/agent/session.js";
import { closeDiskCacheDatabase } from "../../src/indexer/build-cache.js";
import { placeOf, withBatch3Fixture, type Sources } from "./csharp-java-batch3-fixture.js";
import { coldSnapshot, probeAnswers, type ProbeSites, type Site } from "./warm-builds.js";

const SUPPLIER = "src/model.rs";
const USER = "src/checks.rs";
const ALTERNATE = "src/alternate.rs";
const DECOY = "src/decoy.rs";
const SUPPLIED = "pub struct Repo;\nimpl Repo { pub fn save(&self) -> i32 { 1 } }\n";
const SOURCES: Sources = {
  "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
  "src/lib.rs": "mod model;\nmod alternate;\nmod decoy;\nmod checks;\npub use model::*;\n",
  [USER]: [
    "use super::*;",
    "pub struct Holder { pub repo: Repo }",
    "pub fn run(h: &Holder, r: &Repo) -> i32 { h.repo.save() + r.save() }",
    "",
  ].join("\n"),
  [ALTERNATE]: "pub struct Repo;\nimpl Repo { pub fn save(&self) -> i32 { 2 } }\n",
  [DECOY]: "pub struct Repo;\nimpl Repo { pub fn save(&self) -> i32 { 3 } }\n",
};
const FIELD_USE: Site = { file: USER, line: 3, token: "save" };
const PARAMETER_USE: Site = { ...FIELD_USE, occurrence: 2 };
const ALTERNATE_SAVE: Site = { file: ALTERNATE, line: 2, token: "save" };
const DECOY_SAVE: Site = { file: DECOY, line: 2, token: "save" };
const SUPPLIER_SAVE: Site = { file: SUPPLIER, line: 2, token: "save" };

/** What the supplying module holds, and the file whose `save` the glob-imported `Repo` reaches. */
type Step = { supplier: string | null; target: string | null };
const STEPS: readonly Step[] = [
  // The crate root's `pub use model::*` finds no module file to read.
  { supplier: null, target: null },
  // The module is added and declares `Repo` itself.
  { supplier: SUPPLIED, target: SUPPLIER },
  // It is edited to re-export another file's `Repo` by name, then by glob.
  { supplier: "pub use crate::alternate::Repo;\n", target: ALTERNATE },
  { supplier: "pub use crate::alternate::*;\n", target: ALTERNATE },
  // Two globs supply `Repo`, and then the module declares no `Repo` at all.
  { supplier: "pub use crate::alternate::*;\npub use crate::decoy::*;\n", target: null },
  { supplier: "pub struct Store;\n", target: null },
  // It is restored, deleted, and restored again.
  { supplier: SUPPLIED, target: SUPPLIER },
  { supplier: null, target: null },
  { supplier: SUPPLIED, target: SUPPLIER },
];

/**
 * `checks.rs` names `Repo` through `use super::*` and never changes, while the module the crate root re-exports it
 * from is added, edited, deleted and restored. Each step must give a cold build's goto, references with coverage,
 * rename safety and call edges in a warm memory index, a warm disk index and a reopened disk index.
 */
export async function expectRustGlobImportTransitions(cache: "memory" | "disk"): Promise<void> {
  await withBatch3Fixture("cg-rust-glob-import-cache-", SOURCES, async ({ root }) => {
    const options = { cache, threads: 1, logLevel: "silent" } as const;
    const session = createAgentSession({ root, buildOptions: options });
    const supplierFile = path.join(root, SUPPLIER);
    async function check({ supplier, target }: Step): Promise<void> {
      const sources: Sources = supplier === null ? SOURCES : { ...SOURCES, [SUPPLIER]: supplier };
      const declarations = [ALTERNATE_SAVE, DECOY_SAVE, ...(supplier?.includes("impl Repo") ? [SUPPLIER_SAVE] : [])];
      const probe: ProbeSites = { uses: [FIELD_USE, PARAMETER_USE], declarations, rename: true, detail: true };
      session.invalidate();
      const expected = await probeAnswers(root, await coldSnapshot(root), probe);
      expect(await probeAnswers(root, await session.loadProject(), probe)).toEqual(expected);
      if (cache === "disk") {
        closeDiskCacheDatabase(root, options);
        const reopened = createAgentSession({ root, buildOptions: options });
        expect(await probeAnswers(root, await reopened.loadProject(), probe)).toEqual(expected);
      }
      // The cold build is the oracle; these assertions keep it from agreeing with the warm builds on a wrong answer.
      const site = ({ file, line, token, occurrence }: Site): string => {
        const position = placeOf(sources, { file, line, token, ...(occurrence ? { nth: occurrence } : {}) });
        return `${file}:${position.line}:${position.column}`;
      };
      const uses = [FIELD_USE, PARAMETER_USE].map(site);
      const reached = target !== null;
      const declared = reached ? site({ file: target, line: 2, token: "save" }) : "not_found";
      expect(expected.gotos).toEqual([declared, declared]);
      expect(expected.calls).toEqual(reached ? uses.map((use) => `${USER}:run -> ${target}:save @${use}`).sort() : []);
      declarations.forEach((declaration, position) => {
        const own = site(declaration);
        const sites = declaration.file === target ? [own, ...uses].sort() : [own];
        expect(expected.references[position], declaration.file).toEqual({
          coverage: reached ? "complete" : "partial",
          sites,
        });
        expect(expected.renames[position], declaration.file).toMatchObject({ safe: reached, sites });
      });
    }
    try {
      for (const step of STEPS) {
        if (step.supplier === null) await rm(supplierFile, { force: true });
        else await writeFile(supplierFile, step.supplier);
        await check(step);
      }
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
}
