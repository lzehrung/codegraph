import { writeFile } from "node:fs/promises";
import { expect } from "vitest";
import { createAgentSession } from "../../src/agent/session.js";
import { buildProjectIndex, type ProjectIndex } from "../../src/index.js";
import { closeDiskCacheDatabase } from "../../src/indexer/build-cache.js";
import {
  expectGoto,
  expectReferences,
  placeOf,
  withBatch3Fixture,
  type Batch3Fixture,
} from "./csharp-java-batch3-fixture.js";
import { coldSnapshot, probeAnswers } from "./warm-builds.js";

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

export async function expectRustWrittenReceiverTransitions(cache: "memory" | "disk"): Promise<void> {
  await withBatch3Fixture("cg-rust-written-receiver-cache-", SOURCES, async ({ root, files }) => {
    const options = { cache, threads: 1, logLevel: "silent" } as const;
    const session = createAgentSession({ root, buildOptions: options });
    const probe = { uses: [USE, FIELD_USE], declarations: [OTHER_SAVE], rename: true };
    async function check(target: string | null): Promise<void> {
      session.invalidate();
      const expected = await probeAnswers(root, await coldSnapshot(root), probe);
      expect(await probeAnswers(root, await session.loadProject(), probe)).toEqual(expected);
      if (cache === "disk") {
        closeDiskCacheDatabase(root, options);
        const reopened = createAgentSession({ root, buildOptions: options });
        expect(await probeAnswers(root, await reopened.loadProject(), probe)).toEqual(expected);
      }
      expect(expected.gotos[0]?.split(":")[0]).toBe(target ?? "not_found");
      const use = `${ROOT}:2:${placeOf(SOURCES, USE).column}`;
      expect(expected.calls).toEqual(target ? [`${ROOT}:run -> ${target}:save @${use}`] : []);
      if (target === DECOY) {
        const method = `${DECOY}:1:${placeOf(SOURCES, OTHER_SAVE).column}`;
        expect(expected.renames[0]).toMatchObject({ safe: true, sites: [use, method].sort() });
      }
    }
    try {
      await check(MODEL);
      await writeFile(files[MODEL]!, MODEL_SOURCE.replace("repo: Repo", "repo: crate::other::Repo"));
      await check(DECOY);
      await writeFile(files[MODEL]!, MODEL_SOURCE + "mod nested { pub struct Repo; }\n");
      await check(MODEL);
      // Member lookup reads the impls in the type's own file; an impl moved to another file is not found.
      await writeFile(files[MODEL]!, MODEL_SOURCE.replace(IMPL, ""));
      await writeFile(files[METHODS]!, IMPL.replace("impl Repo", "impl crate::model::Repo"));
      await check(null);
      await writeFile(files[METHODS]!, METHOD_SOURCE);
      await writeFile(files[MODEL]!, MODEL_SOURCE + `const UNREADABLE: i32 = ${"(".repeat(700)}1${")".repeat(700)};\n`);
      await check(null);
      await writeFile(files[MODEL]!, MODEL_SOURCE);
      await check(MODEL);
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
}
