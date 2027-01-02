import os from "node:os";
import path from "node:path";
import fsp from "node:fs/promises";
import { expect, it } from "vitest";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  type ProjectIndex,
} from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";

it.each(["memory", "disk"] as const)(
  "keeps Ruby default-value bindings cold-equal through %s cache lifecycle changes",
  async (cache) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ruby-default-cache-"));
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ruby-default-cache-data-"));
    let file = path.join(root, "defaults.rb");
    const source = "def helper; 42; end\ndef first(a, b = a, c = helper); [a, b, c]; end\n";
    const options = { cache, cacheDir, threads: 1, useNativeWorkers: false };
    const describe = async (index: ProjectIndex): Promise<string[]> => {
      const answers: string[] = [];
      for (const mod of index.byFile.values()) {
        const lines = (await fsp.readFile(mod.file, "utf8")).split("\n");
        for (const [offset, line] of lines.entries()) {
          for (const token of line.matchAll(/\b(?:helper|first|a|b|c)\b/g)) {
            const use = { file: mod.file, line: offset + 1, column: token.index + 1 };
            const found = await goToDefinition(index, use);
            const refs = await findReferences(index, use);
            answers.push(
              JSON.stringify({
                use,
                target: found.status === "ok" ? found.definition : found,
                references: refs.status === "ok" ? refs.references : refs,
                coverage: refs.status === "ok" ? refs.referenceCoverage : undefined,
              }),
            );
          }
        }
      }
      const graph = await buildSymbolGraphDetailed(index);
      answers.push(...graph.edges.map((edge) => JSON.stringify(edge)));
      return answers.sort();
    };
    const answersAt = async (step: string): Promise<string[]> => {
      const warm = await describe(await buildProjectIndexIncremental(root, options));
      const reopened = await describe(await buildProjectIndex(root, options));
      const cold = await describe(await buildProjectIndex(root, { ...options, cache: "off" }));
      expect(warm, `${step}: incremental`).toEqual(cold);
      expect(reopened, `${step}: full`).toEqual(cold);
      if (cache === "disk") {
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
        expect(await describe(await buildProjectIndex(root, options)), `${step}: disk reload`).toEqual(cold);
      }
      return cold;
    };
    try {
      await fsp.writeFile(file, source);
      const baseline = await answersAt("initial");
      await answersAt("unchanged");
      await fsp.writeFile(file, source.replace("b = a", "b = helper"));
      await answersAt("default edited");
      await fsp.writeFile(file, source);
      expect(await answersAt("default restored")).toEqual(baseline);
      const moved = path.join(root, "moved.rb");
      await fsp.rename(file, moved);
      file = moved;
      await answersAt("file renamed");
      const original = path.join(root, "defaults.rb");
      await fsp.rename(file, original);
      file = original;
      expect(await answersAt("file renamed back")).toEqual(baseline);
      await fsp.rm(file);
      await answersAt("file deleted");
      await fsp.writeFile(file, source);
      expect(await answersAt("file restored")).toEqual(baseline);
    } finally {
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
      await fsp.rm(root, { recursive: true, force: true });
      await fsp.rm(cacheDir, { recursive: true, force: true });
    }
  },
);
