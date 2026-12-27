import { rename, writeFile } from "node:fs/promises";
import { expect } from "vitest";
import { buildProjectIndex, buildProjectIndexIncremental, type ProjectIndex } from "../../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../../src/indexer/build-cache.js";
import { expectGoto, placeOf, withBatch3Fixture, type Batch3Fixture } from "./csharp-java-batch3-fixture.js";
import { byEngine } from "./engine.js";
import { probeAnswers, snapshotOf, type Site } from "./warm-builds.js";

const OWNER = "store/methods.go";
const MOVED = "store/moved.go";
const DECOY = "other/other.go";
const HOLDER = "holder/types.go";
const CLIENT = "app/main.go";
const method = (file: string, line = 2): Site => ({ file, line, token: "Save" });
const fieldUse = method(CLIENT, 3);
const promotedUse = method(CLIENT, 4);
const explicitUse = method(CLIENT, 5);
const explicitType = { ...explicitUse, token: "Repo" };
const repoType = { file: "store/types.go", line: 2, token: "Repo" };
const embeddedRepo = { file: HOLDER, line: 3, token: "Repo", nth: 2 };
const directUse = method("direct/direct.go", 3);
const holder = 'package holder\nimport p "example.test/written/store"\ntype Holder struct { Named *p.Repo; *p.Repo }\n';
const ownerMethods = "package store\nfunc (*Repo) Save() {}\nfunc (*Peer) Save() {}\n";

export const GO_WRITTEN_RECEIVER_SOURCES = {
  "go.mod": "module example.test/written\n\ngo 1.22\n",
  "store/types.go": "package store\ntype Repo struct{}\ntype Peer struct{}\ntype Saver interface { Save() }\n",
  [OWNER]: ownerMethods,
  [DECOY]: "package other\nfunc (*Repo) Save() {}\ntype Repo struct{}\n",
  [HOLDER]: holder,
  [CLIENT]: [
    "package app",
    'import "example.test/written/holder"',
    "func Field(h *holder.Holder) { h.Named.Save() }",
    "func Promoted(h *holder.Holder) { h.Save() }",
    "func Explicit(h *holder.Holder) { h.Repo.Save() }",
    "",
  ].join("\n"),
  "direct/direct.go": [
    "package direct",
    'import "example.test/written/store"',
    "func Direct(r *store.Repo) { r.Save() }",
    "",
  ].join("\n"),
  "direct/closer.go": [
    "package direct",
    'import "io"',
    "type File struct{}",
    "func (*File) Close() error { return nil }",
    "func NewFile() *File { return &File{} }",
    "func Unproven() error { var x io.Closer = NewFile(); return x.Close() }",
    "",
  ].join("\n"),
};

function location(site: Site): string {
  const { line, column } = placeOf(GO_WRITTEN_RECEIVER_SOURCES, site);
  return `${site.file}:${line}:${column}`;
}

export async function expectGoWrittenReceiverGoto(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  for (const use of [fieldUse, promotedUse, explicitUse, directUse])
    await expectGoto(fixture, index, use, method(OWNER));
  await expectGoto(
    fixture,
    index,
    explicitType,
    byEngine("a Go method or field reached through a known value", repoType, embeddedRepo),
  );
  await expectGoto(fixture, index, { file: "direct/closer.go", line: 6, token: "Close" }, "not_found");
}

export async function expectGoWrittenReceiverReferences(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  const targets = [method(OWNER), method(DECOY), repoType];
  const answers = await probeAnswers(fixture.root, await snapshotOf(fixture.root, index), {
    uses: [],
    declarations: targets,
    rename: true,
    newName: "Persist",
  });
  const original = answers.references[0];
  if (!original || typeof original === "string") throw new Error("No references for Store.Repo.Save");
  expect(original.sites).toContain(location(directUse));
  const expected = [fieldUse, promotedUse, explicitUse, directUse].map(location);
  const preview = answers.renames?.[0];
  expect(preview && typeof preview !== "string" ? preview.safe : undefined).toBe(false);
  if (original.coverage === "complete") expect(original.sites).toEqual(expect.arrayContaining(expected));
  else expect(original.coverage).toBe("partial");
  const decoy = answers.references[1];
  if (!decoy || typeof decoy === "string") throw new Error("No references for Other.Repo.Save");
  expect(decoy.sites).toEqual(["other/other.go:2:14"]);
  const typeReferences = answers.references[2];
  if (!typeReferences || typeof typeReferences === "string") throw new Error("No references for Store.Repo");
  const typeSites = [
    "direct/direct.go:3:22",
    "holder/types.go:3:31",
    "holder/types.go:3:40",
    "store/methods.go:2:8",
    location(repoType),
  ];
  const typeEdits = [location(explicitType), ...typeSites];
  expect(typeReferences).toEqual({
    coverage: "complete",
    sites: byEngine("a Go method or field reached through a known value", typeEdits, typeSites),
  });
  expect(answers.renames?.[2]).toEqual({ safe: true, sites: typeEdits });
}

export async function expectGoWrittenReceiverTransitions(cache: "memory" | "disk"): Promise<void> {
  await withBatch3Fixture("cg-go-written-receivers-", GO_WRITTEN_RECEIVER_SOURCES, async ({ root, files }) => {
    const options = { cache, threads: 1, logLevel: "silent" } as const;
    const moved = files[OWNER]!.replace(/methods\.go$/u, "moved.go");
    const verify = async (
      owner: string,
      field: string,
      promoted: string,
      explicit = `${owner}:2:14`,
      embedded = "store/types.go:2:6",
    ) => {
      const uses = [fieldUse, promotedUse, explicitUse, explicitType, directUse];
      const declarations = [method(owner), method(owner, 3), method(DECOY), repoType];

      const answers = async (index: ProjectIndex) =>
        probeAnswers(root, await snapshotOf(root, index), {
          uses,
          declarations,
          rename: true,
          detail: true,
          newName: "Persist",
        });
      const warm = await answers(await buildProjectIndexIncremental(root, options));
      const cold = await answers(await buildProjectIndex(root, { ...options, cache: "off" }));
      expect(warm).toEqual(cold);
      if (cache === "disk") {
        closeDiskCacheDatabase(root, options);
        expect(await answers(await buildProjectIndex(root, options))).toEqual(cold);
      }
      const selectedEmbed =
        embedded === "not_found"
          ? embedded
          : byEngine("a Go method or field reached through a known value", embedded, location(embeddedRepo));
      expect(cold.gotos).toEqual([field, promoted, explicit, selectedEmbed, `${owner}:2:14`]);
      const calls = [
        `app/main.go:Field -> ${field.split(":")[0]}:Save @${location(fieldUse)}`,
        `direct/closer.go:Unproven -> direct/closer.go:NewFile @${location({ file: "direct/closer.go", line: 6, token: "NewFile" })}`,
        `direct/direct.go:Direct -> ${owner}:Save @${location(directUse)}`,
      ];
      if (promoted !== "not_found")
        calls.push(`app/main.go:Promoted -> ${promoted.split(":")[0]}:Save @${location(promotedUse)}`);
      if (explicit !== "not_found")
        calls.push(`app/main.go:Explicit -> ${explicit.split(":")[0]}:Save @${location(explicitUse)}`);
      expect(cold.calls).toEqual(calls.sort());
    };
    try {
      await verify(OWNER, `${OWNER}:2:14`, `${OWNER}:2:14`);
      await writeFile(files[HOLDER]!, holder.replace("Named *p.Repo", "Named *p.Peer"));
      await verify(OWNER, `${OWNER}:3:14`, `${OWNER}:2:14`);
      await writeFile(files[HOLDER]!, holder.replace("written/store", "written/other"));
      await verify(OWNER, `${DECOY}:2:14`, `${DECOY}:2:14`, `${DECOY}:2:14`, `${DECOY}:3:6`);
      await writeFile(files[HOLDER]!, holder);
      await rename(files[OWNER]!, moved);
      await verify(MOVED, `${MOVED}:2:14`, `${MOVED}:2:14`);
      await writeFile(files[HOLDER]!, holder.replace("; *p.Repo", "; *p.Repo; *p.Peer"));
      await verify(MOVED, `${MOVED}:2:14`, "not_found");
      await writeFile(files[HOLDER]!, holder.replace("; *p.Repo", ""));
      await verify(MOVED, `${MOVED}:2:14`, "not_found", "not_found", "not_found");
      await writeFile(files[HOLDER]!, holder);
      await rename(moved, files[OWNER]!);
      await verify(OWNER, `${OWNER}:2:14`, `${OWNER}:2:14`);
    } finally {
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
    }
  });
}
