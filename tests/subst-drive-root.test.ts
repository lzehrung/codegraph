import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  findReferences,
  goToDefinition,
  listProjectFiles,
  type BuildReport,
  type ProjectIndex,
} from "../src/index.js";
import { closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { normalizePath } from "../src/util/paths.js";
import { createRootAliasRegistry } from "./helpers/aliased-roots.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";
import { requestAt, siteOf, writeFiles } from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();
const aliases = createRootAliasRegistry();
// More than three distinct root names make the import resolver read the directory instead of just probing files.
const NAMES = ["mod0", "mod1", "mod2", "mod3", "mod4"];
const CALL_LINE = NAMES.length + 1;
const SETTINGS = { logLevel: "silent", threads: 1 } as const;

async function answers(root: string, index: ProjectIndex) {
  const targets: string[] = [];
  const references: Array<{ coverage: string; sites: string[] } | string> = [];
  for (const name of NAMES) {
    const use = await requestAt(root, { file: "main.ts", line: CALL_LINE, token: name });
    const go = await goToDefinition(index, use);
    targets.push(go.status === "ok" ? siteOf(root, go.definition.file, go.definition.range) : go.status);
    const declaration = await requestAt(root, { file: `${name}.ts`, line: 1, token: name });
    const refs = await findReferences(index, declaration);
    references.push(
      refs.status === "ok"
        ? {
            coverage: refs.referenceCoverage.state,
            sites: refs.references.map((ref) => siteOf(root, ref.file, ref.range)).sort(),
          }
        : refs.status,
    );
  }
  return { targets, references };
}

afterEach(async () => {
  await aliases.release();
  await roots.cleanup();
});

it.skipIf(process.platform !== "win32")("lists and updates a project at a subst drive root", async (ctx) => {
  const root = await fsp.realpath(await roots.create("cg-subst-root-"));
  const drive = await aliases.create("subst drive", root, ctx);
  const sources = {
    ...Object.fromEntries(NAMES.map((name) => [`${name}.ts`, `export function ${name}() { return 1; }\n`])),
    "main.ts": `${NAMES.map((name) => `import { ${name} } from "./${name}";\n`).join("")}export const sum = ${NAMES.map((name) => `${name}()`).join(" + ")};\n`,
    "decoy.ts": "export function mod0() { return 2; }\nexport const decoy = mod0();\n",
  };
  await writeFiles(root, { ...sources, ".gitignore": "ignored.ts\n", "ignored.ts": "export const ignored = 1;\n" });

  const listed = Object.keys(sources)
    .map((file) => normalizePath(path.join(drive, file)))
    .sort();
  expect.soft(await listProjectFiles(drive), "non-Git discovery keeps the logical drive spelling").toEqual(listed);

  runGit(root, ["init", "-q"]);
  runGit(root, ["add", "-A"]);
  runGit(root, ["commit", "-qm", "seed"]);
  const real = await answers(root, await buildProjectIndex(root, { ...SETTINGS, cache: "off" }));
  expect(real.targets).toEqual(NAMES.map((name) => `${name}.ts:1:17`));
  expect(real.references).toEqual(
    NAMES.map((name, i) => ({
      coverage: "complete",
      sites: [`${name}.ts:1:17`, `main.ts:${i + 1}:10`, `main.ts:${CALL_LINE}:${20 + 9 * i}`].sort(),
    })),
  );

  const cacheDir = await roots.create("cg-subst-cache-");
  const options = { ...SETTINGS, cache: "disk", cacheDir } as const;
  try {
    await buildProjectIndexIncremental(drive, options);
    const report: BuildReport = { timings: {} };
    const updated = await buildProjectIndexIncremental(drive, { ...options, report });
    expect.soft(report.manifest).toEqual({ used: true, reused: true });
    expect.soft(report.files?.parsed).toBe(0);
    const aliased = await answers(drive, updated);
    expect.soft(aliased.targets).toEqual(real.targets);
    expect.soft(aliased.references).toEqual(real.references);
  } finally {
    closeDiskCacheDatabase(drive, options);
  }
});
