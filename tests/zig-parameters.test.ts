import { rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { buildProjectIndex, buildProjectIndexIncremental } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { coldSnapshot, probeAnswers, requestAt, snapshotOf, writeFiles } from "./helpers/warm-builds.js";

it("keeps Zig parameter goto, references, rename and cross-file calls equal after edits and cache reopen", async () => {
  const scratch = await mkTmpDir("cg-zig-parameters-");
  const memoryRoot = path.join(scratch, "memory");
  const diskRoot = path.join(scratch, "disk");
  const memory = { cache: "memory", threads: 1, logLevel: "silent" } as const;
  const disk = { ...memory, cache: "disk", cacheDir: path.join(scratch, "cache") } as const;
  const file = "use.zig";
  const sources = {
    "api.zig": "pub const Ops = struct { pub fn run(_: @This()) i32 { return 1; } };\n",
    [file]: [
      'const api = @import("api.zig");',
      "pub fn invoke(receiver: api.Ops, run: i32) i32 {",
      "    const result = receiver.run();",
      "    return result + run;",
      "}",
      "",
    ].join("\n"),
  };
  const roots = [memoryRoot, diskRoot];
  const parameter = { file, line: 2, token: "run" };
  const selector = { file, line: 3, token: "run" };
  const use = { file, line: 4, token: "run" };
  try {
    for (const root of roots) await writeFiles(root, sources);
    await buildProjectIndex(memoryRoot, memory);
    await buildProjectIndex(diskRoot, disk);
    for (const phase of [
      "initial",
      "remove parameter",
      "restore parameter",
      "move file",
      "move back",
      "delete",
      "restore",
    ]) {
      for (const root of roots) {
        const target = path.join(root, file);
        const moved = path.join(root, "moved.zig");
        if (phase === "move file") await rename(target, moved);
        else if (phase === "move back") await rename(moved, target);
        else if (phase === "delete") await unlink(target);
        else if (phase === "remove parameter") await writeFile(target, sources[file].replace(", run: i32", ""));
        else if (phase !== "initial") await writeFile(target, sources[file]);
      }
      const currentFile = phase === "move file" ? "moved.zig" : file;
      const visible = phase !== "delete";
      const bindsParameter = visible && phase !== "remove parameter";
      const queries = {
        uses: visible
          ? [
              { ...selector, file: currentFile },
              { ...use, file: currentFile },
            ]
          : [],
        declarations: bindsParameter ? [{ ...parameter, file: currentFile }] : [],
        rename: true,
      };
      const cold = await probeAnswers(memoryRoot, await coldSnapshot(memoryRoot), queries);
      const parameterLocation = async (site: typeof use) => {
        const position = await requestAt(memoryRoot, { ...site, file: currentFile });
        return `${currentFile}:${position.line}:${position.column}`;
      };
      const declaration = bindsParameter ? await parameterLocation(parameter) : "not_found";
      expect(cold.gotos, phase).toEqual(visible ? ["api.zig:1:33", declaration] : []);
      const sites = bindsParameter ? [declaration, await parameterLocation(use)] : [];
      expect(cold.references, phase).toEqual(bindsParameter ? [{ coverage: "complete", sites }] : []);
      expect(cold.renames, phase).toEqual(bindsParameter ? [{ safe: true, sites }] : []);
      expect(cold.calls, phase).toEqual(visible ? [`${currentFile}:invoke -> api.zig:run @${currentFile}:3:29`] : []);
      const warmMemory = await buildProjectIndexIncremental(memoryRoot, memory);
      const warmDisk = await buildProjectIndexIncremental(diskRoot, disk);
      expect(await probeAnswers(memoryRoot, await snapshotOf(memoryRoot, warmMemory), queries), phase).toEqual(cold);
      expect(await probeAnswers(diskRoot, await snapshotOf(diskRoot, warmDisk), queries), phase).toEqual(cold);
      closeDiskCacheDatabase(diskRoot, disk);
      const reopened = await buildProjectIndex(diskRoot, disk);
      expect(await probeAnswers(diskRoot, await snapshotOf(diskRoot, reopened), queries), phase).toEqual(cold);
    }
  } finally {
    closeDiskCacheDatabase(diskRoot, disk);
    clearMemoryCache();
    await rm(scratch, { recursive: true, force: true });
  }
});
