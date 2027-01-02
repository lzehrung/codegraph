import { rm } from "node:fs/promises";
import { useTypeScriptEngine } from "./helpers/engine.js";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import { detailedGraphRecords } from "./helpers/detailed-graph-records.js";
import {
  clearMemoryCache,
  closeDiskCacheDatabase,
  tryLoadDetailedSymbolGraphSnapshot,
} from "../src/indexer/build-cache.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { coldSnapshot, moveFile, probeAnswers, writeFiles, type ProbeSites } from "./helpers/warm-builds.js";

const temps = createTempRootRegistry();

describe("C-family declaration-only graph uses across cache updates", () => {
  it.each([
    { language: "c", header: "h", cache: "memory" },
    { language: "c", header: "h", cache: "disk" },
    { language: "cpp", header: "hpp", cache: "memory" },
    { language: "cpp", header: "hpp", cache: "disk" },
  ] as const)("matches cold after edits and relocations ($language, $cache)", async ({ language, header, cache }) => {
    useTypeScriptEngine("a C or C++ function that several files declare");
    const prototype = { file: `api.${header}`, line: 1, token: "area" };
    const definition = { file: `api.${language}`, line: 2, token: "area" };
    const call = { file: `main.${language}`, line: 2, token: "area" };
    const decoy = { file: `decoy.${language}`, line: 1, token: "area" };
    const sources = {
      [prototype.file]: "int area(int width);\n",
      [definition.file]: `#include "${prototype.file}"\nint area(int width) { return width * width; }\n`,
      [call.file]: `#include "${prototype.file}"\nint use_area(void) { return area(2); }\n`,
      [decoy.file]: "static int area(int width) { return width; }\n",
    };
    const readFile = `read.${language}`;
    const declaredOnly = (name: string) => `#include "${name}"\nint read_area(void) { int area; return 0; }\n`;
    const useInstead = (name: string) => `#include "${name}"\nint read_area(void) { return area(9); }\n`;
    const root = await temps.create("cg-c-family-uses-");
    const cacheDir = await temps.create("cg-c-family-uses-cache-");
    const options = { cache, cacheDir, threads: 1, logLevel: "silent" } as const;
    const open = () => createAgentSession({ root, buildOptions: options, freshness: { policy: "manual" } });
    let session = open();
    const original = prototype.file;
    const moved = `lib/${original}`;

    const writeIncludes = async (header: string, readSource: string) => {
      await writeFiles(root, {
        [definition.file]: sources[definition.file]!.replace(`"${original}"`, `"${header}"`),
        [call.file]: sources[call.file]!.replace(`"${original}"`, `"${header}"`),
        [readFile]: readSource,
      });
    };
    try {
      await writeFiles(root, { ...sources, [readFile]: declaredOnly(original) });
      const compare = async (step: string, target: string | undefined, realUse: boolean) => {
        session.invalidate();
        if (cache === "disk") {
          closeDiskCacheDatabase(root, options);
          clearMemoryCache();
          session = open();
        }
        const warm = await session.loadProject();
        const cold = await coldSnapshot(root);
        const read = { file: readFile, line: 2, token: "area" };
        const probe: ProbeSites = {
          uses: realUse ? [call, read] : [call],
          declarations: [definition, decoy, ...(target ? [{ ...prototype, file: target }] : [])],
          rename: true,
          detail: true,
        };
        const answers = await probeAnswers(root, warm, probe);
        expect(answers, step).toEqual(await probeAnswers(root, cold, probe));
        expect(detailedGraphRecords(warm.symbolGraph), step).toEqual(detailedGraphRecords(cold.symbolGraph));
        const callers = [`${definition.file}:area`, `${call.file}:use_area`, `${readFile}:read_area`];
        const uses = answers.uses?.filter(
          (edge) => edge.endsWith(":area @") && callers.some((caller) => edge.startsWith(`${caller} -> `)),
        );
        const expected = target ? [`${call.file}:use_area -> ${target}:area @`] : [];
        if (realUse && target) expected.push(`${readFile}:read_area -> ${target}:area @`);
        expect(uses, step).toEqual(expected.sort());
        if (cache === "disk") {
          const sidecar = await tryLoadDetailedSymbolGraphSnapshot(root, options, warm.index);
          if (!sidecar) throw new Error(`${step}: no detailed graph persisted`);
          expect(detailedGraphRecords(sidecar), step).toEqual(detailedGraphRecords(cold.symbolGraph));
        }
      };

      await compare("declaration only", original, false);
      await writeFiles(root, { [readFile]: useInstead(original) });
      await compare("edit name into call", original, true);
      await rm(path.join(root, original));
      await compare("delete header", undefined, true);
      await writeFiles(root, { [original]: sources[original]! });
      await compare("restore header", original, true);
      await moveFile(root, original, moved);
      await writeIncludes(moved, useInstead(moved));
      await compare("relocate header and retarget includes", moved, true);
      await moveFile(root, moved, original);
      await writeIncludes(original, useInstead(original));
      await compare("rename back", original, true);
      await writeFiles(root, { [readFile]: declaredOnly(original) });
      await compare("restore declaration-only name", original, false);
    } finally {
      session.invalidate();
      if (cache === "disk") closeDiskCacheDatabase(root, options);
      await temps.cleanup();
    }
  });
});
