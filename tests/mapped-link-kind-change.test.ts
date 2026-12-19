import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProjectIndex, buildProjectIndexIncremental } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { createTempRootRegistry, isSymlinkUnavailable } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";
import {
  bindings,
  coldSnapshot,
  edges,
  probeAnswers,
  snapshotOf,
  writeFiles,
  type ProbeSites,
} from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();
const openCaches: Array<{ root: string; options: { cache: "disk"; cacheDir: string } }> = [];

afterEach(async () => {
  for (const { root, options } of openCaches.splice(0)) closeDiskCacheDatabase(root, options);
  clearMemoryCache();
  await roots.cleanup();
});

/** Whether this account may create links (Windows asks for a privilege); the tests skip without. */
const SYMLINKS_AVAILABLE = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-kind-change-probe-"));
  try {
    fs.mkdirSync(path.join(dir, "target"));
    fs.writeFileSync(path.join(dir, "target", "file.txt"), "");
    fs.symlinkSync("target", path.join(dir, "dir-link"), "dir");
    fs.symlinkSync(path.join("target", "file.txt"), path.join(dir, "file-link"), "file");
    return true;
  } catch (error) {
    if (isSymlinkUnavailable(error)) return false;
    throw error;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();

const LIBRARY = "export function area() { return 1; }\n";
const RESTORED_TIME = new Date("2024-01-01T00:00:00Z");

/** `known.custom` is a TypeScript file only through the extension mapping, as in a project with its own extension. */
const EXTENSIONS = { ".custom": "ts" } as const;

const FIXTURE: Record<string, string> = {
  "codegraph.config.json": JSON.stringify({ languages: { extensions: EXTENSIONS } }),
  "main.ts": 'import { area } from "./known.custom";\nexport const result = area();\n',
  "decoy.ts": LIBRARY,
  "safe.txt": LIBRARY,
  "dirtarget/inner.ts": "export function inner() { return 3; }\n",
};

/** A directory has no declaration to ask about, so its probe asks about the decoy alone. */
function probeFor(kind: Kind): ProbeSites {
  const declarations = [{ file: "decoy.ts", line: 1, token: "area" }];
  if (kind !== "link to a directory") declarations.push({ file: "known.custom", line: 1, token: "area" });
  return {
    uses: [
      { file: "main.ts", line: 1, token: "area" },
      { file: "main.ts", line: 2, token: "area" },
    ],
    declarations,
    rename: true,
    newName: "measure",
    detail: true,
  };
}

type Kind = "regular file" | "link to a file" | "link to a directory";

type Variant = {
  name: string;
  cache: "memory" | "disk";
  /** How the path is known to Git: not at all, untracked, or tracked as a regular file. */
  git: "none" | "untracked" | "tracked";
};

const VARIANTS: readonly Variant[] = (["memory", "disk"] as const).flatMap((cache) =>
  (["none", "untracked", "tracked"] as const).map((git) => ({ name: `${cache} cache, Git: ${git}`, cache, git })),
);

/**
 * The path kinds `known.custom` takes in turn, ending where a regular file and a link to a file each return from a
 * directory link. A link to a directory is not a source file, so a binding to it stays external.
 */
const KINDS: readonly Kind[] = [
  "regular file",
  "link to a directory",
  "link to a file",
  "link to a directory",
  "regular file",
  "link to a directory",
  "link to a file",
];

async function shape(root: string, kind: Kind): Promise<void> {
  const target = path.join(root, "known.custom");
  await fsp.rm(target, { recursive: true, force: true });
  if (kind === "regular file") {
    await fsp.writeFile(target, LIBRARY, "utf8");
    await fsp.utimes(target, RESTORED_TIME, RESTORED_TIME);
  } else if (kind === "link to a file") {
    await fsp.symlink(path.join(root, "safe.txt"), target, "file");
  } else {
    await fsp.symlink(path.join(root, "dirtarget"), target, "dir");
  }
}

describe.skipIf(!SYMLINKS_AVAILABLE)("a mapped path that changes between a file and a link to a directory", () => {
  it.each(VARIANTS)(
    "binds its importer like a cold build at every step ($name)",
    async ({ cache, git }) => {
      const root = await roots.create("cg-kind-change-");
      const cacheDir = await roots.create("cg-kind-change-cache-");
      const options = {
        cache,
        ...(cache === "disk" ? { cacheDir } : {}),
        languageExtensions: EXTENSIONS,
        logLevel: "silent",
        threads: 1,
      } as const;
      if (cache === "disk") openCaches.push({ root, options: { cache, cacheDir } });
      const reopen = (): void => {
        if (cache !== "disk") return;
        closeDiskCacheDatabase(root, { cache, cacheDir });
        clearMemoryCache();
      };
      await writeFiles(root, FIXTURE);
      if (git === "tracked") await fsp.writeFile(path.join(root, "known.custom"), LIBRARY, "utf8");
      if (git !== "none") {
        runGit(root, ["init", "-q"]);
        runGit(root, ["add", "-A"]);
        runGit(root, ["commit", "-qm", "base"]);
      }
      await shape(root, "regular file");

      for (const [step, kind] of KINDS.entries()) {
        if (step) await shape(root, kind);
        const label = `step ${step} (${kind})`;
        const probe = probeFor(kind);
        const cold = await coldSnapshot(root, options);
        const expected = await probeAnswers(root, cold, probe);
        // Git lists a link to a file as a file. A scan of the file system lists no link, and neither lists a link to
        // a directory, so the importer stays external for those.
        const listed = kind === "regular file" || (kind === "link to a file" && git !== "none");
        const bound = listed ? "known.custom:1:17" : "not_found";
        expect(expected.gotos, `${label}: cold`).toEqual([bound, bound]);
        for (const [name, build] of [
          ["update", buildProjectIndexIncremental],
          ["full build", buildProjectIndex],
        ] as const) {
          reopen();
          const index = await build(root, options);
          expect(await probeAnswers(root, await snapshotOf(root, index), probe), `${label}: ${name}`).toEqual(expected);
          // The link to a directory is no module of the index, whether Git tracks the path or not. A regular file and a
          // link to a file are modules, except that a scan of the file system lists no link.
          const indexed = [...index.byFile.keys()].some((file) => path.basename(file) === "known.custom");
          expect(indexed, `${label}: ${name}: known.custom is a module`).toBe(listed);
          // A build of a project with no Git resolves an unlisted link to a file by probing the disk, where an update keeps
          // the import external. Neither indexes the link, and every answer above is the same.
          if (git === "none" && kind === "link to a file") continue;
          expect(bindings(index, root)["main.ts"], `${label}: ${name}`).toEqual(bindings(cold.index, root)["main.ts"]);
          expect(edges(index, root), `${label}: ${name}`).toEqual(edges(cold.index, root));
          // Git's index holds a tracked path as the regular file it was committed as, so a full build does not crawl the
          // directory that a new link there reaches, while an update does. That crawl adds files below the link only.
          if (git === "tracked") continue;
          expect([...index.byFile.keys()].sort(), `${label}: ${name}`).toEqual([...cold.index.byFile.keys()].sort());
        }
      }
    },
    120_000,
  );

  it("does not list a link to a directory as a source file", async () => {
    const root = await roots.create("cg-kind-change-list-");
    await writeFiles(root, FIXTURE);
    runGit(root, ["init", "-q"]);
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-qm", "base"]);
    await fsp.symlink(path.join(root, "dirtarget"), path.join(root, "linked.custom"), "dir");
    await fsp.symlink(path.join(root, "safe.txt"), path.join(root, "file.custom"), "file");
    const index = await buildProjectIndex(root, {
      cache: "off",
      languageExtensions: EXTENSIONS,
      logLevel: "silent",
      threads: 1,
    });
    const listed = [...index.byFile.keys()].map((file) => path.relative(root, file).replace(/\\/g, "/"));
    expect(listed).toContain("file.custom");
    expect(listed).toContain("dirtarget/inner.ts");
    expect(listed).not.toContain("linked.custom");
  });
});
