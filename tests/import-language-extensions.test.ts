import fsp from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import {
  buildProjectIndex,
  findReferences,
  getUnresolvedImports,
  goToDefinition,
  type ProjectIndex,
} from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { requestAt, warmMatchingCold, WARM_BUILDS, writeFiles, type Site } from "./helpers/warm-builds.js";
import { byEngine } from "./helpers/engine.js";

const coldOptions = { cache: "off", threads: 1, logLevel: "silent" } as const;
const keyUse = { line: 2, token: "key" };
const tsDeclaration = "export const key = 1;\n";
const rubyDeclaration = "class Config; end\n";

type ImportCase = {
  file: string;
  source: string;
  specifier: string;
  target: string;
  declaration: string;
  decoy?: string;
  decoyToken?: string;
  site?: Omit<Site, "file">;
  kind?: "heuristic" | "reexport";
  extraFiles?: Record<string, string>;
};

const swift: ImportCase = {
  file: "main.swift",
  source: "import Config\n",
  specifier: "Config",
  target: "Config.swift",
  declaration: "struct Config {}\n",
  decoy: "Config.js",
  site: { line: 1, token: "Config" },
};
const astro: ImportCase = {
  file: "page.astro",
  source: '---\nimport Comp from "./Comp";\n---\n<Comp />\n',
  specifier: "./Comp",
  target: "Comp.astro",
  declaration: "<p>Hello</p>\n",
  decoy: "Comp.rb",
  decoyToken: "Comp",
};
const mdx: ImportCase = {
  ...astro,
  file: "page.mdx",
  source: 'import Comp from "./Comp";\n\n<Comp />\n',
  target: "Comp.tsx",
  declaration: "export default function Comp() { return <p>Hello</p>; }\n",
};
const fixtures: ImportCase[] = [
  swift,
  {
    file: "main.go",
    source: 'package main\nimport "Config"\nvar key = Config.Key\n',
    specifier: "Config",
    // A Go import names a package directory, never the file beside it.
    target: "Config/config.go",
    declaration: "package Config\nvar Key = 1\n",
    extraFiles: { "Config.go": "package main\nvar Key = 2\n" },
    decoy: "Config.js",
    site: { line: 3, token: "Key" },
  },
  {
    file: "main.rb",
    source: "require 'Config'\nrequire_relative 'Config'\nConfig\n",
    specifier: "Config",
    target: "Config.rb",
    declaration: rubyDeclaration,
    decoy: "Config.js",
    site: { line: 3, token: "Config" },
  },
  {
    file: "main.php",
    source: "<?php\nrequire './Config';\nConfig::KEY;\n",
    specifier: "./Config",
    target: "Config.php",
    declaration: "<?php\nclass Config { const KEY = 1; }\n",
    decoy: "Config.js",
    site: { line: 3, token: "Config" },
  },
  ...["Config", "user.service", "foo.config", "foo.min"].map((stem) => ({
    file: "main.ts",
    source: `import { key } from "./${stem}";\nkey;\n`,
    specifier: `./${stem}`,
    target: `${stem}.ts`,
    declaration: tsDeclaration,
    decoy: `${stem}.rb`,
    decoyToken: "key",
    site: keyUse,
  })),
  astro,
  mdx,
  ...(
    [
      ["js", "js", "module.exports = 1;\n"],
      ["ts", "ts", "module.exports = 1;\n"],
      ["js", "json", "{}\n"],
      ["js", "css", "body { color: red; }\n"],
      ["js", "html", "<p>Hello</p>\n"],
      ["js", "vue", "<template><p>Hello</p></template>\n"],
      ["js", "svelte", "<p>Hello</p>\n"],
    ] as const
  ).map(([language, extension, declaration]) => ({
    file: `main.${language}`,
    source: 'const path = require("path");\nconst dep = require(path.join(__dirname, "dep"));\n',
    specifier: "./dep",
    target: `dep.${extension}`,
    declaration,
    decoy: "dep.rb",
    kind: "heuristic" as const,
  })),
  {
    file: "main.rb",
    source: 'require File.join(__dir__, "dep")\n',
    specifier: "./dep",
    target: "dep.rb",
    declaration: rubyDeclaration,
    decoy: "dep.js",
    kind: "heuristic",
  },
  {
    file: "main.rb",
    source: "require 'pkg'\nConfig\n",
    specifier: "pkg",
    target: "pkg.rb",
    declaration: rubyDeclaration,
    decoy: "pkg/config.go",
    site: { line: 2, token: "Config" },
  },
];

const reexports = [
  { form: "{ key }", specifier: "./Config", stem: "Config" },
  { form: "*", specifier: "./Other", stem: "Other" },
  {
    form: "*",
    specifier: "@local/provider/leaf",
    stem: "packages/provider/leaf",
    manifests: {
      "package.json": '{"workspaces":["packages/*"]}',
      "packages/provider/package.json": '{"name":"@local/provider"}',
    },
  },
];
for (const { form, specifier, stem, manifests } of reexports) {
  fixtures.push({
    kind: "reexport",
    file: "barrel.ts",
    source: `export ${form} from "${specifier}";\n`,
    specifier,
    target: `${stem}.ts`,
    declaration: tsDeclaration,
    decoy: `${stem}.rb`,
    decoyToken: "key",
    site: keyUse,
    extraFiles: { "consumer.ts": 'import { key } from "./barrel";\nkey;\n', ...manifests },
  });
}

async function assertTarget(
  index: ProjectIndex,
  root: string,
  fixture: ImportCase,
  target: string | undefined,
  cold?: ProjectIndex,
): Promise<void> {
  const { file, site, specifier, decoy, kind } = fixture;
  const importer = normalizePath(path.join(root, file));
  const targetPath = target ? normalizePath(path.join(root, target)) : undefined;
  const to = targetPath ? { type: "file", path: targetPath } : { type: "external", name: specifier };
  expect(index.graph.edges.filter((edge) => edge.from === importer && edge.raw === specifier)).toEqual([
    expect.objectContaining({ to, ...(kind === "heuristic" ? { resolved: "heuristic" } : {}) }),
  ]);
  const unresolved = getUnresolvedImports(index.graph, { projectRoot: root, includeGraphOnly: true });
  expect(unresolved.find(({ name }) => name === specifier)?.importers).toEqual(
    target ? undefined : [{ file: importer, raw: specifier }],
  );
  const module = index.byFile.get(fileIdentityKey(importer))!;
  if (kind === "reexport") {
    const destinations = module.exports.flatMap((entry) => {
      if (entry.type === "local" || (entry.moduleSpecifier ?? entry.fromModule) !== specifier) return [];
      return [normalizePath(entry.fromModule)];
    });
    expect(destinations).toEqual([targetPath ?? specifier]);
  } else if (kind !== "heuristic") {
    const destinations = module.imports
      .filter((binding) => binding.from === specifier)
      .map(({ resolved }) => (typeof resolved === "string" ? resolved : resolved?.external));
    expect(new Set(destinations)).toEqual(new Set([targetPath ?? specifier]));
  }
  const consumer = kind === "reexport" ? "consumer.ts" : file;
  if (site) {
    const request = await requestAt(root, { file: consumer, ...site });
    const definition = await goToDefinition(index, request);
    if (cold) expect(definition).toEqual(await goToDefinition(cold, request));
    // PHP does not include a file by half of its name. Without a manifest, the only class of the name is still meant.
    const left = normalizePath(path.join(root, fixture.target));
    const isOnly = fixture.file.endsWith(".php") && index.byFile.has(fileIdentityKey(left));
    const opened = byEngine("a PHP class without a manifest above it", targetPath, isOnly ? left : targetPath);
    expect(definition.status === "ok" ? definition.definition.file : definition.status).toBe(opened ?? "not_found");
  }
  if (decoy && !cold) {
    const request = await requestAt(root, {
      file: decoy,
      line: decoy.endsWith(".go") ? 2 : 1,
      token: fixture.decoyToken ?? "Config",
    });
    const result = await findReferences(index, request);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      const users = result.references.map((reference) => reference.file);
      expect(users).not.toContain(importer);
      expect(users).not.toContain(normalizePath(path.join(root, consumer)));
    }
  }
}

it.each(fixtures)("limits $file ($specifier, $target) to its import family", async (fixture) => {
  const root = await mkTmpDir("cg-import-family-");
  const { file, source, specifier, target, declaration, decoy, extraFiles } = fixture;
  const files = { ...extraFiles, [file]: source, [target]: declaration };
  if (decoy) {
    if (decoy.endsWith(".go")) files[decoy] = "package pkg\nvar Config = 0\n";
    else if (decoy.endsWith(".js")) files[decoy] = "export const Config = 0;\n";
    else if (fixture.decoyToken === "key") files[decoy] = "def key; end\n";
    else if (fixture.decoyToken === "Comp") files[decoy] = "class Comp; end\n";
    else files[decoy] = rubyDeclaration;
  }
  const options = { ...coldOptions, graph: { dynamicImportHeuristics: fixture.kind === "heuristic" } };
  await writeFiles(root, files);
  // PHP includes the file with exactly the written name.
  const isExact =
    file.endsWith(".php") && !path.extname(specifier) && byEngine("the file where a PHP class should be", false, true);
  await assertTarget(await buildProjectIndex(root, options), root, fixture, isExact ? undefined : target);
  await fsp.rm(path.join(root, target));
  await assertTarget(await buildProjectIndex(root, options), root, fixture, undefined);
});

type Transition = [file: string, source: string | null | { moveFrom: string }, target: string | undefined];

async function checkTransitions(fixture: ImportCase, steps: Transition[]): Promise<void> {
  for (const warm of WARM_BUILDS) {
    const root = await mkTmpDir("cg-import-family-warm-");
    const disk = { cache: "disk" } as const;
    try {
      await writeFiles(root, { [fixture.file]: fixture.source });
      for (const [file, source, target] of steps) {
        if (source === null) await fsp.rm(path.join(root, file));
        else if (typeof source === "object") await fsp.rename(path.join(root, source.moveFrom), path.join(root, file));
        else if (file !== fixture.file) await writeFiles(root, { [file]: source });
        const checked = await warmMatchingCold(warm, root);
        await assertTarget(checked.index, root, fixture, target, checked.cold);
        if (warm.name.startsWith("disk")) {
          closeDiskCacheDatabase(root, disk);
          clearMemoryCache();
          const reopened = await warmMatchingCold(warm, root);
          await assertTarget(reopened.index, root, fixture, target, reopened.cold);
        }
      }
    } finally {
      closeDiskCacheDatabase(root, disk);
      clearMemoryCache();
    }
  }
}

it("matches cold as unrelated JSON and a Swift module appear and disappear", async () => {
  const { target, declaration } = swift;
  await checkTransitions(swift, [
    [swift.file, swift.source, undefined],
    ["Config.json", '{"key":1}\n', undefined],
    ["Config.json", null, undefined],
    [target, declaration, target],
    ["Config.json", '{"key":1}\n', target],
    ["Moved.txt", { moveFrom: target }, undefined],
    [target, { moveFrom: "Moved.txt" }, target],
    [target, null, undefined],
    ["Config.json", null, undefined],
  ]);
});

it.each([astro, mdx])("refreshes a JSON import in $file after deletion and restoration", async (fixture) => {
  await checkTransitions(fixture, [
    ["Comp.json", '{"key":1}\n', "Comp.json"],
    ["Comp.json", null, undefined],
    ["Comp.json", '{"key":1}\n', "Comp.json"],
    ...(fixture === astro
      ? ([
          [fixture.target, fixture.declaration, "Comp.json"],
          ["Comp.json", null, fixture.target],
          ["Comp.json", '{"key":1}\n', "Comp.json"],
        ] satisfies Transition[])
      : []),
  ]);
});
