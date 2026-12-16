import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildProjectIndex,
  buildProjectIndexFromFiles,
  buildProjectIndexIncremental,
  findReferences,
  goToDefinition,
  type BuildOptions,
  type ProjectIndex,
} from "../src/index.js";
import { loadManifest } from "../src/indexer/build-cache.js";
import { normalizePath } from "../src/util/paths.js";
import { createRootAliasRegistry } from "./helpers/aliased-roots.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { requestAt, siteOf, writeFiles } from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();
const aliases = createRootAliasRegistry();

// Unlink the alias before removing the directory it names.
afterEach(async () => {
  await aliases.release();
  await roots.cleanup();
});

const MAIN = "main.ts";
const TARGET = "manual/value.ts";
const SOURCES = {
  [MAIN]: 'import { value } from "./manual/value";\nexport const answer = value();\n',
  [TARGET]: "export function value() { return 1; }\n",
  "decoy/value.ts": "export function value() { return -1; }\n",
};

const DISK_OPTIONS = { cache: "disk", threads: 1, logLevel: "silent" } as const satisfies BuildOptions;
const at = (root: string, file: string): string => normalizePath(path.join(root, file));

async function navigationAnswers(root: string, index: ProjectIndex) {
  const goto = await goToDefinition(index, await requestAt(root, { file: MAIN, line: 2, token: "value" }));
  const refs = await findReferences(index, await requestAt(root, { file: TARGET, line: 1, token: "value" }));
  return {
    goto: goto.status === "ok" ? siteOf(root, goto.definition.file, goto.definition.range) : goto.status,
    references:
      refs.status === "ok"
        ? {
            coverage: refs.referenceCoverage.state,
            sites: refs.references.map(({ file, range }) => siteOf(root, file, range)).sort(),
          }
        : refs.status,
  };
}

type FileInputCase = {
  entry: string;
  seed?: boolean;
  writesManifest: boolean;
  build: (root: string, files: [main: string, target: string], options: BuildOptions) => Promise<ProjectIndex>;
};

const CASES: readonly FileInputCase[] = [
  {
    entry: "buildProjectIndexFromFiles",
    writesManifest: false,
    build: buildProjectIndexFromFiles,
  },
  {
    entry: "filesAreProjectScope",
    writesManifest: false,
    build: (root, files, options) =>
      buildProjectIndexIncremental(root, { ...options, files, filesAreProjectScope: true }),
  },
  {
    entry: "incremental files",
    seed: true,
    writesManifest: true,
    build: (root, [, target], options) => buildProjectIndexIncremental(root, { ...options, files: [target] }),
  },
  {
    entry: "additionalFiles",
    writesManifest: true,
    build: (root, [, target], options) => buildProjectIndexIncremental(root, { ...options, additionalFiles: [target] }),
  },
];

describe.each(["junction", "subst drive"] as const)("file inputs through a %s alias", (kind) => {
  it.for(CASES)("$entry rebases absolute files from the physical root", async (variant, context) => {
    const parent = await fsp.realpath(await roots.create("cg-aliased-file-inputs-"));
    const root = path.join(parent, "project");
    await writeFiles(root, SOURCES);
    const alias = await aliases.create(kind, root, context);
    const realOptions = {
      ...DISK_OPTIONS,
      cacheDir: path.join(parent, "cold-cache"),
      discovery: { useGitignore: false, ignoreGlobs: ["decoy/**"] },
    };
    const aliasOptions = {
      ...DISK_OPTIONS,
      cacheDir: path.join(parent, "alias-cache"),
      discovery: { useGitignore: false, ignoreGlobs: ["decoy/**", "manual/**"] },
    };

    const cold = await buildProjectIndex(root, realOptions);
    const coldManifest = await loadManifest(root, realOptions);
    const coldKeys = Object.keys(coldManifest?.files ?? {}).sort();
    expect(coldKeys).toEqual([at(root, MAIN), at(root, TARGET)]);
    const expectedKeys = coldKeys.map((file) => at(alias, path.relative(root, file))).sort();
    const coldAnswers = await navigationAnswers(root, cold);
    expect(coldAnswers).toEqual({
      goto: "manual/value.ts:1:17",
      references: {
        coverage: "complete",
        sites: ["main.ts:1:10", "main.ts:2:23", "manual/value.ts:1:17"],
      },
    });

    if (variant.seed) {
      // `files` adds a target the current manifest does not list. The seed keeps this on the update path.
      await buildProjectIndex(alias, aliasOptions);
      expect(Object.keys((await loadManifest(alias, aliasOptions))?.files ?? {})).toEqual([at(alias, MAIN)]);
    }
    const index = await variant.build(alias, [at(root, MAIN), at(root, TARGET)], aliasOptions);
    expect([...index.byFile.values()].map(({ file }) => file).sort()).toEqual(expectedKeys);
    expect([...(index.manifestEntries?.keys() ?? [])].sort()).toEqual(expectedKeys);
    expect(await navigationAnswers(alias, index)).toEqual(coldAnswers);

    const manifest = await loadManifest(alias, aliasOptions);
    if (variant.writesManifest) expect(Object.keys(manifest?.files ?? {}).sort()).toEqual(expectedKeys);
    else expect(manifest).toBeNull();
  });
});
