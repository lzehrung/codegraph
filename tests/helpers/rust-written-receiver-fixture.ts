import { buildProjectIndex, type ProjectIndex } from "../../src/index.js";
import { expectGoto, expectReferences, withBatch3Fixture, type Batch3Fixture } from "./csharp-java-batch3-fixture.js";

const ROOT = "src/lib.rs";
const MODEL = "src/model.rs";
const METHODS = "src/methods.rs";
const DECOY = "src/other.rs";
const IMPL = "impl Repo { pub fn save(&self) -> i32 { 1 } }\n";
const MODEL_SOURCE = `pub struct Repo;\n${IMPL}pub struct Holder { pub repo: Repo }\n`;
const METHOD_SOURCE = "pub fn helper() {}\n";
const ROOT_SOURCE = [
  "mod model; mod methods; mod other;",
  "pub fn run(p: &model::Holder) -> i32 { p.repo.save() }",
  "",
].join("\n");
const SAVE = { file: MODEL, line: 2, token: "save" };
const USE = { file: ROOT, line: 2, token: "save" };
const FIELD = { file: MODEL, line: 3, token: "repo" };
const FIELD_USE = { ...USE, token: "repo" };
const OTHER_SAVE = { file: DECOY, line: 1, token: "save" };
const SOURCES = {
  "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
  [ROOT]: ROOT_SOURCE,
  [MODEL]: MODEL_SOURCE,
  [METHODS]: METHOD_SOURCE,
  [DECOY]: "pub struct Repo; impl Repo { pub fn save(&self) -> i32 { 2 } }\n",
};

export async function withRustWrittenReceiverFixture(
  run: (fixture: Batch3Fixture, index: ProjectIndex) => Promise<void>,
): Promise<void> {
  await withBatch3Fixture("cg-rust-written-receiver-", SOURCES, async (fixture) => {
    await run(fixture, await buildProjectIndex(fixture.root, { cache: "off", logLevel: "silent" }));
  });
}

export async function expectRustWrittenReceiverGoto(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  await expectGoto(fixture, index, FIELD_USE, FIELD);
  await expectGoto(fixture, index, USE, SAVE);
}

export async function expectRustWrittenReceiverReferences(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  await expectReferences(fixture, index, FIELD, [FIELD, FIELD_USE], "complete");
  await expectReferences(fixture, index, SAVE, [SAVE, USE], "complete");
  await expectReferences(fixture, index, OTHER_SAVE, [OTHER_SAVE], "complete");
}
