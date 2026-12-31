import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect } from "vitest";
import { createAgentSession } from "../../src/agent/session.js";
import { closeDiskCacheDatabase } from "../../src/indexer/build-cache.js";
import { withBatch3Fixture } from "./csharp-java-batch3-fixture.js";
import { isInRust } from "./engine.js";
import { coldSnapshot, probeAnswers, requestAt, type Site } from "./warm-builds.js";

const RUST_ENGINE = isInRust("rust");

const lib = "src/lib.rs";
const tools = "src/tools.rs";
const decoy = "src/decoy.rs";
const importLine = "use crate::tools::act;";
const src = (inlineUse: string, blockUse: string) =>
  [
    "mod tools; mod decoy; use crate::decoy::act;",
    "fn outside() { act(); }",
    "mod inner {",
    `    ${inlineUse}`,
    "    fn in_module() { act(); }",
    "    mod nested { fn no_import() { act(); } }",
    "}",
    "fn in_block() {",
    "    {",
    `        ${blockUse}`,
    "        { act(); }",
    "    }",
    "    act();",
    "}",
    "",
  ].join("\n");
export const RUST_INLINE_IMPORT_SOURCES = {
  "Cargo.toml": '[package]\nname = "scope-probe"\nversion = "0.1.0"\nedition = "2021"\n',
  [lib]: src(importLine, ""),
  [tools]: "pub fn act() {}\n",
  [decoy]: "pub fn act() {}\n",
};
const site = (file: string, line: number): Site => ({ file, line, token: "act" });
const uses = [2, 5, 6, 11, 13].map((line) => site(lib, line));
const declarations = [site(tools, 1), site(decoy, 1)];

type Step = { inlineUse: string; blockUse: string; targets: readonly (string | null)[] };
const steps: readonly Step[] = [
  { inlineUse: "", blockUse: "", targets: [decoy, null, null, decoy, decoy] },
  { inlineUse: importLine, blockUse: "", targets: [decoy, tools, null, decoy, decoy] },
  { inlineUse: "", blockUse: importLine, targets: [decoy, null, null, tools, decoy] },
  { inlineUse: "use crate::tools::*;", blockUse: "", targets: [decoy, tools, null, decoy, decoy] },
  { inlineUse: "use super::*;", blockUse: "", targets: [decoy, decoy, null, decoy, decoy] },
  { inlineUse: "", blockUse: "", targets: [decoy, null, null, decoy, decoy] },
  { inlineUse: importLine, blockUse: "", targets: [decoy, tools, null, decoy, decoy] },
];

export async function expectRustInlineImportTransitions(cache: "memory" | "disk"): Promise<void> {
  await withBatch3Fixture("cg-rust-inline-import-cache-", RUST_INLINE_IMPORT_SOURCES, async ({ root }) => {
    const options = { cache, threads: 1, logLevel: "silent" } as const;
    const session = createAgentSession({ root, buildOptions: options });
    async function place(at: Site): Promise<string> {
      const { line, column } = await requestAt(root, at);
      return `${at.file}:${line}:${column}`;
    }
    try {
      for (const { inlineUse, blockUse, targets } of steps) {
        await writeFile(path.join(root, lib), src(inlineUse, blockUse));
        session.invalidate();
        const probe = { uses, declarations, rename: true, detail: true };
        const expected = await probeAnswers(root, await coldSnapshot(root), probe);
        expect(await probeAnswers(root, await session.loadProject(), probe)).toEqual(expected);
        if (cache === "disk") {
          closeDiskCacheDatabase(root, options);
          const reopened = createAgentSession({ root, buildOptions: options });
          expect(await probeAnswers(root, await reopened.loadProject(), probe)).toEqual(expected);
        }
        const targetPlaces = await Promise.all(declarations.map(place));
        expect(expected.gotos).toEqual(
          targets.map((target) => (target ? targetPlaces[target === tools ? 0 : 1] : "not_found")),
        );
        const origins = ["outside", "in_module", "no_import", "in_block", "in_block"];
        const usePlaces = await Promise.all(uses.map(place));
        expect(expected.calls).toEqual(
          targets
            .flatMap((target, i) => (target ? [`${lib}:${origins[i]} -> ${target}:act @${usePlaces[i]}`] : []))
            .sort(),
        );
        for (const [i, file] of [tools, decoy].entries()) {
          const refs = [targetPlaces[i]!, ...usePlaces.filter((_, siteIndex) => targets[siteIndex] === file)];
          if (file === decoy) refs.push(await place(site(lib, 1)));
          if (file === tools && inlineUse === importLine) refs.push(await place(site(lib, 4)));
          if (file === tools && blockUse === importLine) refs.push(await place(site(lib, 10)));
          expect(expected.references[i]).toMatchObject({ sites: refs.sort() });
          expect(expected.renames[i]).toMatchObject({ sites: refs });
        }
      }
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
}

const parentGlobSource = (scope: "block" | "module" | "none") =>
  [
    "pub fn helper() {}",
    "mod decoy;",
    "mod inner {",
    scope === "module" ? "    use super::*;" : "",
    "    fn run() {",
    `        { ${scope === "block" ? "use super::*; " : ""}{ helper(); } }`,
    "        helper();",
    "    }",
    "    fn sibling() { helper(); }",
    "}",
    "fn use_decoy() { decoy::helper(); }",
    "",
  ].join("\n");

export const RUST_BLOCK_PARENT_GLOB_SOURCES = {
  "Cargo.toml": RUST_INLINE_IMPORT_SOURCES["Cargo.toml"],
  [lib]: parentGlobSource("block"),
  [decoy]: "pub fn helper() {}\n",
};

export async function expectRustBlockParentGlobTransitions(cache: "off" | "memory" | "disk"): Promise<void> {
  await withBatch3Fixture("cg-rust-block-parent-glob-", RUST_BLOCK_PARENT_GLOB_SOURCES, async ({ root }) => {
    const options = { cache, threads: 1, logLevel: "silent" } as const;
    const session = createAgentSession({ root, buildOptions: options });
    const uses = [6, 7, 9, 11].map((line) => ({ file: lib, line, token: "helper" }));
    const declarations = [lib, decoy].map((file) => ({ file, line: 1, token: "helper" }));
    const probe = { uses, declarations, rename: true };
    const steps = cache === "off" ? (["block"] as const) : (["block", "none", "module", "block"] as const);
    try {
      for (const scope of steps) {
        await writeFile(path.join(root, lib), parentGlobSource(scope));
        session.invalidate();
        const cold = await probeAnswers(root, await coldSnapshot(root), probe);
        if (cache !== "off") expect(await probeAnswers(root, await session.loadProject(), probe)).toEqual(cold);
        if (cache === "disk") {
          closeDiskCacheDatabase(root, options);
          const reopened = createAgentSession({ root, buildOptions: options });
          expect(await probeAnswers(root, await reopened.loadProject(), probe)).toEqual(cold);
        }
        const sites = await Promise.all(
          uses.map(async (at) => `${lib}:${at.line}:${(await requestAt(root, at)).column}`),
        );
        const count = scope === "module" ? 3 : Number(scope === "block");
        const targets = [`${lib}:1:8`, `${decoy}:1:8`];
        expect(cold.gotos).toEqual([
          ...uses.slice(0, 3).map((_, i) => (i < count ? targets[0] : "not_found")),
          targets[1],
        ]);
        const refs = [
          [targets[0], ...sites.slice(0, count)],
          [targets[1], sites[3]],
        ].map((list) => list.sort());
        const doubt = count < 3 ? sites[count] : undefined;
        expect(cold.references).toEqual(
          refs.map((sites) =>
            doubt ? { coverage: "partial", sites, unaccountedOccurrence: doubt } : { coverage: "complete", sites },
          ),
        );
        expect(cold.renames).toEqual(refs.map((sites) => ({ safe: !doubt, sites })));
        expect(cold.calls).toEqual(
          [
            ...["run", "run", "sibling"]
              .slice(0, count)
              .map((caller, i) => `${lib}:${caller} -> ${lib}:helper @${sites[i]}`),
            `${lib}:use_decoy -> ${decoy}:helper @${sites[3]}`,
          ].sort(),
        );
      }
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
}

const scopedTypesSource = [
  "mod data; mod decoy; use crate::decoy::Repo;",
  "fn opaque(_: Box<data::Repo>) {}",
  "fn pattern(p: data::Repo) { let data::Repo { value: _ } = p; }",
  "fn shorthand(value: u8) { let _ = data::Repo { value }; }",
  "mod listed { use crate::{data::{self}}; fn run(_: &data::Repo) {} }",
  "fn decoy_type(_: &Repo) {}",
  "mod shadowed { use super::*; struct Repo; fn run(_: &Repo) {} }",
  "struct ContextSeparator;",
  "fn aliased() { use crate::data::ContextSeparator as Chosen; let _: Option<Chosen> = None; }",
  "",
].join("\n");
const dataFile = "src/data.rs";
const repoSource = "pub struct Repo { pub value: u8 }\npub struct ContextSeparator;\n";
export const RUST_SCOPED_TYPE_SOURCES = {
  "Cargo.toml": RUST_INLINE_IMPORT_SOURCES["Cargo.toml"],
  [lib]: scopedTypesSource,
  [dataFile]: repoSource,
  [decoy]: repoSource,
};

export async function expectRustQualifiedTypeEdges(cache: "off" | "memory" | "disk"): Promise<void> {
  await withBatch3Fixture("cg-rust-qualified-type-edges-", RUST_SCOPED_TYPE_SOURCES, async ({ root }) => {
    const options = { cache, threads: 1, logLevel: "silent" } as const;
    const session = createAgentSession({ root, buildOptions: options });
    const uses = [2, 3, 4, 5, 6].map((line) => ({ file: lib, line, token: "Repo" }));
    const declaration = { file: lib, line: 1, token: "data" };
    const qualifier = { file: lib, line: 5, token: "data", occurrence: 2 };
    const imported = { file: lib, line: 9, token: "ContextSeparator" };
    const aliasUse = { ...imported, token: "Chosen", occurrence: 2 };
    const original = { file: dataFile, line: 2, token: "ContextSeparator" };
    const other = { ...original, file: decoy };
    const local = { ...imported, line: 8 };
    const probe = {
      uses: [...uses, qualifier, imported, aliasUse],
      declarations: [declaration, original, other, local],
      rename: false,
      detail: true,
    };
    const steps = cache === "off" ? [false] : [false, true, false];
    try {
      for (const retarget of steps) {
        const source = retarget
          ? scopedTypesSource
              .replace("crate::{data::{self}}", "crate::{decoy::{self as data}}")
              .replace("crate::data::ContextSeparator", "crate::decoy::ContextSeparator")
          : scopedTypesSource;
        await writeFile(path.join(root, lib), source);
        session.invalidate();
        const cold = await probeAnswers(root, await coldSnapshot(root), probe);
        const listed = retarget ? decoy : dataFile;
        const item = retarget ? `${lib}:1:15` : `${lib}:1:5`;
        expect(cold.gotos).toEqual([
          ...[dataFile, dataFile, dataFile, listed, decoy].map((file) => `${file}:1:12`),
          RUST_ENGINE ? `${listed}:1:1` : item,
          `${listed}:2:12`,
          `${listed}:2:12`,
        ]);
        const qualifierSite = `${lib}:5:${(await requestAt(root, qualifier)).column}`;
        const sites = retarget ? expect.not.arrayContaining([qualifierSite]) : expect.arrayContaining([qualifierSite]);
        expect(cold.references[0]).toMatchObject({ sites });
        const importSite = `${lib}:9:${(await requestAt(root, imported)).column}`;
        const aliasSite = `${lib}:9:${(await requestAt(root, aliasUse)).column}`;
        expect(cold.references[retarget ? 2 : 1]).toMatchObject({
          sites: expect.arrayContaining([importSite, aliasSite]),
        });
        for (const index of [retarget ? 1 : 2, 3]) {
          expect(cold.references[index]).toMatchObject({ sites: expect.not.arrayContaining([importSite]) });
          expect(cold.references[index]).toMatchObject({ sites: expect.not.arrayContaining([aliasSite]) });
        }
        expect(cold.uses?.filter((edge) => edge.endsWith(":Repo @"))).toEqual(
          [
            ...["opaque", "pattern", "shorthand"].map((name) => `${lib}:${name} -> ${dataFile}:Repo @`),
            `${lib}:run -> ${listed}:Repo @`,
            `${lib}:decoy_type -> ${decoy}:Repo @`,
          ].sort(),
        );
        if (cache !== "off") expect(await probeAnswers(root, await session.loadProject(), probe)).toEqual(cold);
        if (cache === "disk") {
          closeDiskCacheDatabase(root, options);
          const reopened = createAgentSession({ root, buildOptions: options });
          expect(await probeAnswers(root, await reopened.loadProject(), probe)).toEqual(cold);
        }
      }
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
}

export const RUST_INLINE_SELF_SOURCES = {
  [lib]: [
    "fn helper() {}",
    "mod inner {",
    "    fn helper() {}",
    "    fn run() { self::helper(); }",
    "}",
    "mod closed { fn later() { self::helper(); } }",
    "",
  ].join("\n"),
};

export async function expectRustInlineSelfTransitions(cache: "memory" | "disk"): Promise<void> {
  await withBatch3Fixture("cg-rust-inline-self-", RUST_INLINE_SELF_SOURCES, async ({ root }) => {
    const options = { cache, threads: 1, logLevel: "silent" } as const;
    const session = createAgentSession({ root, buildOptions: options });
    const sites = [1, 3, 4, 6].map((line) => ({ file: lib, line, token: "helper" }));
    const probe = { uses: sites.slice(2), declarations: sites.slice(0, 2), rename: true };
    const source = RUST_INLINE_SELF_SOURCES[lib];
    try {
      for (const opensParent of [false, true, false]) {
        const edited = opensParent ? source.replace("fn later() { self::", "fn later() { super::") : source;
        await writeFile(path.join(root, lib), edited);
        session.invalidate();
        const cold = await probeAnswers(root, await coldSnapshot(root), probe);
        const [outer, inner, call, sibling] = await Promise.all(
          sites.map(async (site) => `${lib}:${site.line}:${(await requestAt(root, site)).column}`),
        );
        expect(cold.gotos).toEqual([inner, opensParent ? outer : "not_found"]);
        const refs = [opensParent ? [outer, sibling] : [outer], [inner, call]];
        expect(cold.references).toEqual(
          refs.map((sites) =>
            opensParent
              ? { coverage: "complete", sites }
              : { coverage: "partial", sites, unaccountedOccurrence: sibling },
          ),
        );
        expect(cold.renames).toEqual(refs.map((sites) => ({ safe: opensParent, sites })));
        const calls = [`${lib}:run -> ${lib}:helper @${call}`];
        if (opensParent) calls.unshift(`${lib}:later -> ${lib}:helper @${sibling}`);
        expect(cold.calls).toEqual(calls);
        expect(await probeAnswers(root, await session.loadProject(), probe)).toEqual(cold);
        if (cache === "disk") {
          closeDiskCacheDatabase(root, options);
          const reopened = createAgentSession({ root, buildOptions: options });
          expect(await probeAnswers(root, await reopened.loadProject(), probe)).toEqual(cold);
        }
      }
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
}
