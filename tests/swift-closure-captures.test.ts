import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { buildProjectIndex, buildProjectIndexIncremental } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { SWIFT_TRIAL, useTypeScriptEngine } from "./helpers/engine.js";
import { coldSnapshot, probeAnswers, requestAt, snapshotOf, writeFiles, type Site } from "./helpers/warm-builds.js";

const file = "Captures.swift";
const site = (line: number, token: string, occurrence = 1): Site => ({ file, line, token, occurrence });

async function position(root: string, place: Site): Promise<string> {
  const { line, column } = await requestAt(root, place);
  return `${place.file}:${line}:${column}`;
}

it("binds Swift capture names only in their closure bodies, not in the capture initializers", async () => {
  useTypeScriptEngine("a Swift capture declaration");
  const root = await mkTmpDir("cg-swift-capture-list-");
  const source = [
    "final class Image {}",
    "func check(_ image: Image, _ x: Image, _ y: Image) {",
    "  _ = { [image, weak x, y = x] in",
    "    _ = image",
    "    _ = x",
    "    _ = y",
    "    _ = { [image] in image }",
    "  }",
    "  _ = { [y = y] in y }",
    "  _ = (image, x, y)",
    "}",
    "",
  ].join("\n");
  const families = [
    { declaration: site(2, "image"), reads: [site(3, "image"), site(10, "image")], shorthand: true },
    { declaration: site(2, "x:"), reads: [site(3, "x"), site(3, "x", 2), site(10, "x")], shorthand: true },
    { declaration: site(2, "y:"), reads: [site(9, "y", 2), site(10, "y")] },
    { declaration: site(3, "image"), reads: [site(4, "image"), site(7, "image")], shorthand: true },
    { declaration: site(3, "x"), reads: [site(5, "x")], shorthand: true },
    { declaration: site(3, "y"), reads: [site(6, "y")] },
    { declaration: site(7, "image"), reads: [site(7, "image", 2)], shorthand: true },
    { declaration: site(9, "y"), reads: [site(9, "y", 3)] },
  ];
  try {
    await writeFiles(root, { [file]: source });
    const answers = await probeAnswers(root, await coldSnapshot(root), {
      uses: [...families.flatMap(({ reads }) => reads), site(3, "y"), site(9, "y")],
      declarations: families.map(({ declaration, reads }, index) => (index < 3 ? declaration : reads[0]!)),
      rename: true,
    });
    const targets = await Promise.all(families.map(({ declaration }) => position(root, declaration)));
    const sites = await Promise.all(
      families.map(async ({ reads }, index) =>
        [targets[index], ...(await Promise.all(reads.map((read) => position(root, read))))].sort(),
      ),
    );
    expect
      .soft(answers.gotos)
      .toEqual([...families.flatMap(({ reads }, index) => reads.map(() => targets[index])), targets[5], targets[7]]);
    expect
      .soft(answers.references)
      .toEqual(sites.map((sites, index) => ({ coverage: families[index]?.shorthand ? "partial" : "complete", sites })));
    expect.soft(answers.renames).toEqual(sites.map((sites, index) => ({ safe: !families[index]?.shorthand, sites })));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("binds unowned and nested self captures without inventing an explicit outer self declaration", async () => {
  useTypeScriptEngine("a Swift capture declaration");
  const root = await mkTmpDir("cg-swift-self-capture-");
  const source = [
    "final class Owner {",
    "  func check() {",
    "    _ = { [unowned self] in",
    "      _ = self",
    "      _ = { [self] in self }",
    "    }",
    "  }",
    "}",
    "",
  ].join("\n");
  try {
    await writeFiles(root, { [file]: source });
    const outer = site(3, "self");
    const inner = site(5, "self");
    const first = site(4, "self");
    const second = site(5, "self", 2);
    const answers = await probeAnswers(root, await coldSnapshot(root), {
      uses: [outer, first, inner, second],
      declarations: [first, second],
      rename: true,
    });
    const [outerKey, innerKey, firstKey, secondKey] = await Promise.all(
      [outer, inner, first, second].map((place) => position(root, place)),
    );
    expect.soft(answers.gotos).toEqual(["not_found", outerKey, outerKey, innerKey]);
    expect.soft(answers.references).toEqual([
      { coverage: "partial", sites: [outerKey, firstKey, innerKey].sort() },
      { coverage: "partial", sites: [innerKey, secondKey].sort() },
    ]);
    expect.soft(answers.renames).toEqual([
      { safe: false, sites: [outerKey, firstKey, innerKey].sort() },
      { safe: false, sites: [innerKey, secondKey].sort() },
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("keeps a peer file's Swift capture-token reference but rejects an independent rename", async () => {
  useTypeScriptEngine("a Swift capture declaration");
  const root = await mkTmpDir("cg-swift-peer-capture-");
  const outer: Site = { file: "Model.swift", line: 1, token: "image" };
  const capture = site(2, "image");
  const body = site(2, "image", 2);
  try {
    await writeFiles(root, {
      [outer.file]: "let image = 42\n",
      [file]: "func check() {\n  _ = { [image] in image }\n}\n",
    });
    const answers = await probeAnswers(root, await coldSnapshot(root), {
      uses: [capture, body],
      declarations: [outer, body],
      rename: true,
    });
    const [outerKey, captureKey, bodyKey] = await Promise.all(
      [outer, capture, body].map((place) => position(root, place)),
    );
    const sites = [[outerKey, captureKey].sort(), [captureKey, bodyKey].sort()];
    expect.soft(answers.gotos).toEqual([outerKey, captureKey]);
    expect.soft(answers.references).toEqual(sites.map((sites) => ({ coverage: "partial", sites })));
    expect.soft(answers.renames).toEqual(sites.map((sites) => ({ safe: false, sites })));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("does not fall back to an outer Swift binding when a capture list has a parse error", async () => {
  useTypeScriptEngine("a Swift capture declaration");
  const root = await mkTmpDir("cg-swift-capture-recovery-");
  const outer = site(1, "item");
  const outside = site(3, "item");
  const header = site(2, "item");
  const body = site(2, "item", 2);
  try {
    await writeFiles(root, {
      [file]: "func check(_ item: Int) {\n  _ = { [item, value = ] in item }\n  _ = item\n}\n",
    });
    const answers = await probeAnswers(root, await coldSnapshot(root), {
      uses: [header, body, outside],
      declarations: [outer],
      rename: true,
    });
    const target = await position(root, outer);
    const sites = [target, await position(root, outside)].sort();
    expect.soft(answers.gotos).toEqual(["not_found", "not_found", target]);
    expect.soft(answers.references).toEqual([{ coverage: "partial", sites }]);
    expect.soft(answers.renames).toEqual([{ safe: false, sites }]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("keeps the type of a weak capture and its optional binding without typing them from a same-named parameter", async () => {
  const root = await mkTmpDir("cg-swift-capture-receiver-");
  const source = [
    "func check(_ candidate: Inner, _ item: Outer) {",
    "  _ = { [weak item = candidate] in",
    "    item?.use()",
    "    guard let item = item else { return }",
    "    item.use()",
    "  }",
    "  item.use()",
    "}",
    "",
  ].join("\n");
  try {
    await writeFiles(root, {
      [file]: source,
      "Outer.swift": "final class Outer { func use() {} }\n",
      "Inner.swift": "final class Inner { func use() {} }\n",
    });
    const uses = [site(3, "use"), site(5, "use"), site(7, "use")];
    const declarations: Site[] = [
      { file: "Outer.swift", line: 1, token: "use" },
      { file: "Inner.swift", line: 1, token: "use" },
    ];
    const answers = await probeAnswers(root, await coldSnapshot(root), { uses, declarations, rename: true });
    const [outer, inner] = await Promise.all(declarations.map((place) => position(root, place)));
    const [direct, afterGuard, afterClosure] = await Promise.all(uses.map((place) => position(root, place)));
    expect.soft(answers.gotos).toEqual([inner, inner, outer]);
    const sites = [[outer, afterClosure].sort(), [inner, direct, afterGuard].sort()];
    expect.soft(answers.references).toEqual(sites.map((sites) => ({ coverage: "complete", sites })));
    expect.soft(answers.renames).toEqual(sites.map((sites) => ({ safe: true, sites })));
    expect
      .soft(answers.calls)
      .toEqual([
        `${file}:check -> Inner.swift:use @${direct}`,
        `${file}:check -> Inner.swift:use @${afterGuard}`,
        `${file}:check -> Outer.swift:use @${afterClosure}`,
      ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each([
  { capture: "a typed value", parameters: "_ x: Helper, _ d: Decoy", value: "d", proven: true },
  { capture: "a construction", parameters: "_ x: Helper", value: "Decoy()", proven: SWIFT_TRIAL },
])("requires a proven Swift receiver for a capture of $capture", async ({ parameters, value, proven }) => {
  const root = await mkTmpDir("cg-swift-capture-alias-receiver-");
  const uses = [site(2, "run"), site(3, "run")];
  const declarations: Site[] = [
    { file: "Helper.swift", line: 1, token: "run" },
    { file: "Decoy.swift", line: 1, token: "run" },
  ];
  try {
    await writeFiles(root, {
      "Helper.swift": "struct Helper { func run() {} }\n",
      "Decoy.swift": "struct Decoy { func run() {} }\n",
      [file]: `func check(${parameters}) {\n  _ = { [x = ${value}] in x.run() }\n  x.run()\n}\n`,
    });
    const answers = await probeAnswers(root, await coldSnapshot(root), { uses, declarations, rename: true });
    const [helper, decoy] = await Promise.all(declarations.map((place) => position(root, place)));
    const [inside, outside] = await Promise.all(uses.map((place) => position(root, place)));
    expect.soft(answers.gotos).toEqual([proven ? decoy : "not_found", helper]);
    const sites = [[helper, outside].sort(), proven ? [decoy, inside].sort() : [decoy]];
    expect
      .soft(answers.references)
      .toEqual(sites.map((sites) => ({ coverage: proven ? "complete" : "partial", sites })));
    expect.soft(answers.renames).toEqual(sites.map((sites) => ({ safe: proven, sites })));
    const calls = [`${file}:check -> Helper.swift:run @${outside}`];
    if (proven) calls.push(`${file}:check -> Decoy.swift:run @${inside}`);
    if (SWIFT_TRIAL && value === "Decoy()")
      calls.push(`${file}:check -> Decoy.swift:Decoy @${await position(root, site(2, "Decoy"))}`);
    expect.soft(answers.calls).toEqual(calls.sort());
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("keeps Swift capture ownership equal in warm memory and disk when removing and restoring a capture", async () => {
  const scratch = await mkTmpDir("cg-swift-capture-cache-");
  const root = path.join(scratch, "memory");
  const diskRoot = path.join(scratch, "disk");
  const memory = { cache: "memory", threads: 1, logLevel: "silent" } as const;
  const disk = { ...memory, cache: "disk", cacheDir: path.join(scratch, "cache") } as const;
  const source = "func check(_ item: Int) {\n  _ = { [item] in item }\n}\n";
  try {
    for (const directory of [root, diskRoot]) await writeFiles(directory, { [file]: source });
    await buildProjectIndex(root, memory);
    await buildProjectIndex(diskRoot, disk);
    const outer = site(1, "item");
    for (const [phase, text, use, target] of [
      ["captured", source, site(2, "item", 2), site(2, "item")],
      ["edited", source.replace("[item] ", ""), site(2, "item"), outer],
      ["renamed back", source, site(2, "item", 2), site(2, "item")],
      ["deleted", null, undefined, undefined],
      ["restored", source, site(2, "item", 2), site(2, "item")],
    ] as const) {
      for (const directory of [root, diskRoot]) {
        const name = path.join(directory, file);
        if (text === null) await fs.unlink(name);
        else await fs.writeFile(name, text);
      }
      const queries = { uses: use ? [use] : [], declarations: use ? [outer, use] : [], rename: true, detail: true };
      const cold = await probeAnswers(root, await coldSnapshot(root), queries);
      expect.soft(cold.gotos, phase).toEqual(target ? [await position(root, target)] : []);
      const warmMemory = await buildProjectIndexIncremental(root, memory);
      const warmDisk = await buildProjectIndexIncremental(diskRoot, disk);
      expect(await probeAnswers(root, await snapshotOf(root, warmMemory), queries), phase).toEqual(cold);
      expect(await probeAnswers(diskRoot, await snapshotOf(diskRoot, warmDisk), queries), phase).toEqual(cold);
      closeDiskCacheDatabase(diskRoot, disk);
      const reopened = await buildProjectIndex(diskRoot, disk);
      expect(await probeAnswers(diskRoot, await snapshotOf(diskRoot, reopened), queries), phase).toEqual(cold);
    }
  } finally {
    closeDiskCacheDatabase(diskRoot, disk);
    clearMemoryCache();
    await fs.rm(scratch, { recursive: true, force: true });
  }
});
