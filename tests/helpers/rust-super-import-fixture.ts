import { expect } from "vitest";
import type { ProjectIndex } from "../../src/index.js";
import { expectGoto, expectReferences, type Batch3Fixture, type Sources } from "./csharp-java-batch3-fixture.js";
import { isInRust } from "./engine.js";
import { edges, probeAnswers, requestAt, snapshotOf, type Site } from "./warm-builds.js";

const RUST_ENGINE = isInRust("rust");

export const RUST_PARENT_PATHS = ["src/model/mod.rs", "src/model.rs"] as const;
export const RUST_PARENT_SOURCE = "pub mod checks;\npub fn ping() -> i32 { 1 }\n";
export const RUST_SUPER_IMPORTER = "src/model/checks.rs";
export const RUST_SUPER_CALL = { file: RUST_SUPER_IMPORTER, line: 2, token: "ping" };
const RUST_SUPER_NAME = { ...RUST_SUPER_CALL, line: 1 };
const DECOYS: Site[] = [
  { file: "src/lib.rs", line: 3, token: "ping" },
  { file: "src/sibling.rs", line: 1, token: "ping" },
];

export function rustSuperSources(form: "named" | "glob", parent?: string): Sources {
  const importLine = form === "named" ? "use super::ping;" : "use super::*;";
  return {
    "Cargo.toml": '[package]\nname = "rust_super_probe"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lib.rs": "pub mod model;\npub mod sibling;\npub fn ping() -> i32 { 2 }\n",
    "src/sibling.rs": "pub fn ping() -> i32 { 3 }\n",
    [RUST_SUPER_IMPORTER]: `${importLine}\npub fn run() -> i32 { ping() }\n`,
    ...(parent ? { [parent]: RUST_PARENT_SOURCE } : {}),
  };
}

export async function expectRustSuperGoto(fixture: Batch3Fixture, index: ProjectIndex, parent: string): Promise<void> {
  await expectGoto(fixture, index, RUST_SUPER_CALL, { ...RUST_SUPER_CALL, file: parent });
}

export async function expectRustSuperReferences(
  fixture: Batch3Fixture,
  index: ProjectIndex,
  parent: string,
): Promise<void> {
  const declaration = { ...RUST_SUPER_CALL, file: parent };
  await expectReferences(fixture, index, declaration, [declaration, RUST_SUPER_NAME, RUST_SUPER_CALL], "complete");
  for (const decoy of DECOYS) await expectReferences(fixture, index, decoy, [decoy], "complete");
}

export async function rustSuperAnswers(
  root: string,
  index: ProjectIndex,
  form: "named" | "glob",
  parents: readonly string[],
) {
  const parent = parents.length === 1 ? parents[0] : undefined;
  const declarations = [...parents.map((file) => ({ ...RUST_SUPER_CALL, file })), ...DECOYS];
  const answers = await probeAnswers(root, await snapshotOf(root, index), {
    uses: [RUST_SUPER_CALL],
    declarations,
    rename: true,
    detail: true,
  });
  const at = async (site: Site) => {
    const { line, column } = await requestAt(root, site);
    return `${site.file}:${line}:${column}`;
  };
  const call = await at(RUST_SUPER_CALL);
  const target = parent ? await at({ ...RUST_SUPER_CALL, file: parent }) : "not_found";
  expect(answers.gotos).toEqual([target]);
  expect(answers.calls).toEqual(parent ? [`${RUST_SUPER_IMPORTER}:run -> ${parent}:ping @${call}`] : []);
  const useSites = [call];
  if (form === "named") useSites.push(await at(RUST_SUPER_NAME));
  for (const [position, declaration] of declarations.entries()) {
    const ownSite = await at(declaration);
    const sites = (declaration.file === parent ? [ownSite, ...useSites] : [ownSite]).sort();
    expect(answers.references[position], declaration.file).toMatchObject({ sites });
    if (parent) {
      expect(answers.references[position], declaration.file).toMatchObject({ coverage: "complete" });
      if (form === "named" || RUST_ENGINE) {
        expect(answers.renames[position], declaration.file).toMatchObject({ safe: true, sites });
      }
    }
  }
  if (parent && form === "glob" && !RUST_ENGINE) expect(answers.renames[0]).toMatchObject({ safe: false });
  const fileEdges = edges(index, root);
  const moduleTarget = parent ?? "external:model";
  const modelEdges = fileEdges.filter(
    (edge) => edge.startsWith("src/lib.rs -> ") && !edge.endsWith(" -> src/sibling.rs"),
  );
  expect(modelEdges).toEqual([`src/lib.rs -> ${moduleTarget}`]);
  const importEdges = fileEdges.filter((edge) => edge.startsWith(`${RUST_SUPER_IMPORTER} -> `));
  const specifier = form === "named" ? "super::ping" : "super::*";
  expect(importEdges).toEqual([`${RUST_SUPER_IMPORTER} -> ${parent ?? `external:${specifier}`}`]);
  return answers;
}
