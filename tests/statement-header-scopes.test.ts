import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProjectIndexIncremental, type BuildReport } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import type { BuildOptions } from "../src/indexer/types.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { coldSnapshot, probeAnswers, requestAt, snapshotOf, writeFiles, type Site } from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();
const settings = { threads: 1, logLevel: "silent" } as const;

afterEach(async () => {
  clearMemoryCache();
  await roots.cleanup();
});

const cases = [
  {
    language: "Java",
    file: "Use.java",
    other: "Inside.java",
    outer: "Outside.java",
    start: ["package scopes;\nclass Use {", "    Outside value;", "    void run() {"],
    head: "        for (Inside value = new Inside(); ; ) {",
    tail: "            break;",
    end: "    }\n}",
    inside: "package scopes; class Inside { int hit() { return 0; } }",
    outside: "package scopes; class Outside { int hit() { return 0; } }",
  },
  {
    language: "Kotlin",
    file: "use.kt",
    other: "inside.kt",
    outer: "outside.kt",
    start: ["package scopes", "private val value: Outside = Outside()", "fun run(items: List<Inside>) {"],
    head: "    for (value: Inside in items) {",
    end: "}",
    inside: "package scopes\nclass Inside { fun hit(): Int = 0 }",
    outside: "package scopes\nclass Outside { fun hit(): Int = 0 }",
  },
  {
    language: "C#",
    file: "Use.cs",
    other: "Inside.cs",
    outer: "Outside.cs",
    start: ["class Use {", "    Outside value;", "    void run() {"],
    head: "        using (Inside value = new Inside()) {",
    end: "    }\n}",
    inside: "class Inside : System.IDisposable { public int hit() => 0; public void Dispose() {} }",
    outside: "class Outside { public int hit() => 0; }",
  },
  {
    language: "C++",
    file: "use.cpp",
    other: "inside.hpp",
    outer: "outside.hpp",
    start: ['#include "outside.hpp"\n#include "inside.hpp"', "Outside value;", "void run(Inside item) {"],
    head: "    if (Inside value = item) {",
    end: "}",
    inside: "struct Inside { explicit operator bool() const { return true; } int hit() { return 0; } };",
    outside: "struct Outside { int hit() { return 0; } };",
  },
] as const;

const modes = ["memory", "disk", "reopened disk"] as const;

describe.each(cases)("$language statement-header scopes", (example) => {
  it.each(modes)("preserves exact consumer answers across edits in %s", async (mode) => {
    const root = await roots.create("cg-header-scopes-");
    const cacheDir = await roots.create("cg-header-cache-");
    const options: BuildOptions = { ...settings, cache: mode === "memory" ? "memory" : "disk", cacheDir };
    const build = async (report?: BuildReport) => {
      if (mode === "reopened disk") {
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
      }
      return snapshotOf(root, await buildProjectIndexIncremental(root, report ? { ...options, report } : options));
    };
    const { file, other, outer } = example;
    await writeFiles(root, { [other]: example.inside, [outer]: example.outside });
    const declarationLine = example.start[0].includes("\n") ? 3 : 2;
    const member = "value.hit()";
    const headLine = declarationLine + 3;
    const useLines = [headLine - 1, headLine + 1, headLine + 4];
    const semi = example.language === "Kotlin" ? "" : ";";
    const outerDef = { file, line: declarationLine, token: "value" };
    const innerDef = { file, line: headLine, token: "value" };
    const uses = useLines.map((line) => ({ file, line, token: "value" }));
    const position = async (site: Site) => `${site.file}:${site.line}:${(await requestAt(root, site)).column}`;
    const namesake = (target: string, line: number) => `${file}:run -> ${target}:hit @${file}:${line}`;
    const check = async (present: boolean, expectReuse = true) => {
      const declarations = present ? [outerDef, innerDef] : [outerDef];
      const probe = { uses, declarations, rename: true, detail: true };
      const report: BuildReport = { timings: {} };
      const actual = await probeAnswers(root, await build(report), probe);
      if (expectReuse) expect(report.files?.cached).toBeGreaterThanOrEqual(2);
      expect(actual).toEqual(await probeAnswers(root, await coldSnapshot(root), probe));
      const outerId = await position(outerDef);
      const innerId = present ? await position(innerDef) : outerId;
      const [before, inside, after] = await Promise.all(uses.map(position));
      const outerSites = [outerId, before, after, ...(present ? [] : [inside])].sort();
      const refSets = present ? [outerSites, [innerId, inside].sort()] : [outerSites];
      expect(actual.gotos).toEqual([outerId, innerId, outerId]);
      expect(actual.references).toEqual(refSets.map((sites) => ({ coverage: "complete", sites })));
      expect(actual.renames.map((rename) => (typeof rename === "string" ? rename : rename.sites))).toEqual(refSets);
      // Local/header and outer receivers declare different methods with the same name. Check exact edges including absence.
      const hits = actual.calls.filter((edge) => edge.includes(":hit @")).map((edge) => edge.replace(/:\d+$/u, ""));
      expect(hits).toEqual(
        [
          namesake(outer, useLines[0]!),
          namesake(present ? other : outer, useLines[1]!),
          namesake(outer, useLines[2]!),
        ].sort(),
      );
    };
    const text = (present: boolean) =>
      [
        ...example.start,
        `        ${member}${semi}`,
        present ? example.head : "",
        `        ${member}${semi}`,
        present && "tail" in example ? example.tail : "",
        present ? "    }" : "",
        `        ${member}${semi}`,
        example.end,
        "",
      ].join("\n");
    try {
      await writeFiles(root, { [file]: text(false) });
      await check(false, false);
      await writeFiles(root, { [file]: text(true) });
      await check(true);
      await writeFiles(root, { [file]: text(false) });
      await check(false);
      await fsp.rename(path.join(root, file), path.join(root, "disabled.txt"));
      expect((await build()).files).toEqual((await coldSnapshot(root)).files);
      await fsp.rename(path.join(root, "disabled.txt"), path.join(root, file));
      await check(false);
      await fsp.unlink(path.join(root, file));
      const absent = await build();
      const cold = await coldSnapshot(root);
      expect(absent.files).toEqual(cold.files);
      expect(absent.symbolGraph.edges).toEqual(cold.symbolGraph.edges);
      await writeFiles(root, { [file]: text(true) });
      await check(true);
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
});
