import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProjectIndex, buildProjectIndexFromFiles, buildProjectIndexIncremental } from "../src/index.js";
import {
  clearMemoryCache,
  closeDiskCacheDatabase,
  listMemoryCachedModuleFiles,
  memoryCacheLostPayloads,
  peekCachedModule,
} from "../src/indexer/build-cache/module-cache.js";
import { RootBucketedLru, type MemoryCacheRow } from "../src/indexer/build-cache/memory-row-cache.js";
import { SymbolKind, type ModuleIndex, type ProjectIndex } from "../src/indexer/types.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { tryLoadFromCache, writeToCache } from "./helpers/module-cache.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

const MEMORY = { cache: "memory" } as const;
const CAPACITY = 5000;

function moduleFor(file: string, label: string): ModuleIndex {
  return {
    file,
    exports: [],
    imports: [],
    locals: [
      {
        file,
        localName: label,
        kind: SymbolKind.Variable,
        range: { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } },
      },
    ],
  };
}

function remember(root: string, file: string, sig = "sig"): void {
  writeToCache(root, file, sig, moduleFor(file, file), MEMORY);
}

function isCached(root: string, file: string, sig = "sig"): boolean {
  return tryLoadFromCache(root, file, sig, MEMORY) !== null;
}

afterEach(() => clearMemoryCache());

// The memory cache once keyed a row as `root + "::" + file`, so a root that ends in `::name` shared rows with its sibling.
describe("memory module cache rows of colliding roots", () => {
  const base = path.join(os.tmpdir(), "dg-memory-root-buckets");
  const sibling = `${base}-a`;
  const nested = `${base}-a::b`;

  it("lists only the rows that the root wrote", () => {
    remember(nested, "/files/f.ts");

    expect(listMemoryCachedModuleFiles(sibling)).toEqual([]);
    expect(listMemoryCachedModuleFiles(nested)).toEqual(["/files/f.ts"]);

    remember(sibling, "/files/g.ts");
    expect(listMemoryCachedModuleFiles(sibling)).toEqual(["/files/g.ts"]);
    expect(listMemoryCachedModuleFiles(nested)).toEqual(["/files/f.ts"]);
  });

  it("keeps two rows whose root and file spellings concatenate to the same text", () => {
    writeToCache(sibling, "b::/files/x.ts", "sig-sibling", moduleFor("sibling", "sibling"), MEMORY);
    writeToCache(nested, "/files/x.ts", "sig-nested", moduleFor("nested", "nested"), MEMORY);

    expect(tryLoadFromCache(sibling, "b::/files/x.ts", "sig-sibling", MEMORY)?.locals[0]?.localName).toBe("sibling");
    expect(tryLoadFromCache(nested, "/files/x.ts", "sig-nested", MEMORY)?.locals[0]?.localName).toBe("nested");
    expect(listMemoryCachedModuleFiles(sibling)).toEqual(["b::/files/x.ts"]);
    expect(listMemoryCachedModuleFiles(nested)).toEqual(["/files/x.ts"]);
  });

  it("clears only the closed project's rows", () => {
    remember(sibling, "/files/g.ts");
    remember(nested, "/files/f.ts");

    closeDiskCacheDatabase(sibling, MEMORY);

    expect(isCached(sibling, "/files/g.ts")).toBe(false);
    expect(isCached(nested, "/files/f.ts")).toBe(true);
  });

  it("does not delete the other root's row when a build of the sibling retires its candidates", async () => {
    useTypeScriptEngine("module rows");
    const root = await mkTmpDir("dg-memory-root-collision-");
    const other = `${normalizePath(root)}::b`;
    try {
      await fsp.writeFile(path.join(root, "a.php"), "<?php function a() { return 1; }\n", "utf8");
      await fsp.writeFile(
        path.join(root, "b.php"),
        '<?php require_once "./a.php";\nfunction b() { return a(); }\n',
        "utf8",
      );
      remember(other, "/files/f.ts", "sig-other");

      const first = await buildProjectIndex(root, MEMORY);
      const second = await buildProjectIndex(root, MEMORY);
      const cold = await buildProjectIndex(root, { cache: "off" });

      expect([...second.byFile.keys()].sort()).toEqual([...cold.byFile.keys()].sort());
      expect([...first.byFile.keys()].sort()).toEqual([...cold.byFile.keys()].sort());
      expect(second.byFile.get(fileIdentityKey(path.join(root, "b.php")))?.imports[0]?.resolved).toBe(
        cold.byFile.get(fileIdentityKey(path.join(root, "b.php")))?.imports[0]?.resolved,
      );
      expect(listMemoryCachedModuleFiles(other)).toEqual(["/files/f.ts"]);
      expect(isCached(other, "/files/f.ts", "sig-other")).toBe(true);
      expect(listMemoryCachedModuleFiles(root).sort()).toEqual([...cold.byFile.values()].map((mod) => mod.file).sort());
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("memory module cache capacity across roots", () => {
  const rootA = path.join(os.tmpdir(), "dg-memory-capacity-a");
  const rootB = path.join(os.tmpdir(), "dg-memory-capacity-b");

  it("shares one capacity and evicts the globally oldest row", () => {
    remember(rootA, "/files/a-0.ts");
    remember(rootA, "/files/a-1.ts");
    for (let i = 0; i < CAPACITY - 2; i += 1) remember(rootB, `/files/b-${i}.ts`);
    expect(listMemoryCachedModuleFiles(rootA)).toEqual(["/files/a-0.ts", "/files/a-1.ts"]);
    expect(listMemoryCachedModuleFiles(rootB)).toHaveLength(CAPACITY - 2);

    // A new row evicts the oldest row, which belongs to the other root.
    remember(rootB, "/files/b-new.ts");
    expect(listMemoryCachedModuleFiles(rootA)).toEqual(["/files/a-1.ts"]);
    expect(listMemoryCachedModuleFiles(rootB)).toHaveLength(CAPACITY - 1);
    expect(memoryCacheLostPayloads(rootA)).toBe(true);
    expect(memoryCacheLostPayloads(rootB)).toBe(false);
  });

  it("refreshes a row that a hit or a rewrite used, in the global order", () => {
    remember(rootA, "/files/a-0.ts");
    remember(rootA, "/files/a-1.ts");
    remember(rootA, "/files/a-2.ts");
    for (let i = 0; i < CAPACITY - 3; i += 1) remember(rootB, `/files/b-${i}.ts`);

    expect(isCached(rootA, "/files/a-0.ts")).toBe(true);
    remember(rootA, "/files/a-1.ts", "sig-new");

    // Two evictions: the oldest rows are now a-2 and b-0.
    remember(rootB, "/files/b-new-0.ts");
    remember(rootB, "/files/b-new-1.ts");

    expect(listMemoryCachedModuleFiles(rootA)).toEqual(["/files/a-0.ts", "/files/a-1.ts"]);
    expect(listMemoryCachedModuleFiles(rootB)[0]).toBe("/files/b-1.ts");
  });

  it("does not evict when a rewrite replaces a row of a full cache", () => {
    remember(rootA, "/files/a-0.ts");
    for (let i = 0; i < CAPACITY - 1; i += 1) remember(rootB, `/files/b-${i}.ts`);

    remember(rootB, "/files/b-0.ts", "sig-new");

    expect(listMemoryCachedModuleFiles(rootA)).toEqual(["/files/a-0.ts"]);
    expect(memoryCacheLostPayloads(rootA)).toBe(false);
  });
});

describe("memory module cache listing order", () => {
  const root = path.join(os.tmpdir(), "dg-memory-order-a");
  const other = path.join(os.tmpdir(), "dg-memory-order-b");

  it("lists a row that a hit used after the rows it has not", () => {
    remember(root, "/files/a-0.ts");
    remember(root, "/files/a-1.ts");
    remember(root, "/files/a-2.ts");
    expect(listMemoryCachedModuleFiles(root)).toEqual(["/files/a-0.ts", "/files/a-1.ts", "/files/a-2.ts"]);

    expect(isCached(root, "/files/a-0.ts")).toBe(true);

    expect(listMemoryCachedModuleFiles(root)).toEqual(["/files/a-1.ts", "/files/a-2.ts", "/files/a-0.ts"]);
  });

  it("evicts in the order that a hit left, and lists the survivors in that order", () => {
    remember(root, "/files/a-0.ts");
    remember(root, "/files/a-1.ts");
    remember(root, "/files/a-2.ts");
    for (let i = 0; i < CAPACITY - 3; i += 1) remember(other, `/files/b-${i}.ts`);
    expect(isCached(root, "/files/a-0.ts")).toBe(true);

    // The hit moved a-0 behind a-1 and a-2, so these two insertions evict a-1 and a-2.
    remember(other, "/files/b-new-0.ts");
    remember(other, "/files/b-new-1.ts");
    expect(listMemoryCachedModuleFiles(root)).toEqual(["/files/a-0.ts"]);

    // The next insertion evicts the oldest row of the other root, not a-0.
    remember(other, "/files/b-new-2.ts");
    expect(listMemoryCachedModuleFiles(root)).toEqual(["/files/a-0.ts"]);
    expect(listMemoryCachedModuleFiles(other)[0]).toBe("/files/b-1.ts");
  });
});

describe("memory row cache buckets", () => {
  const rows = (count: number): MemoryCacheRow[] =>
    Array.from({ length: count }, (_unused, i) => ({ root: `/root-${i}`, file: "/files/only.ts" }));

  it("keeps no bucket for a root whose last row was deleted", () => {
    const cache = new RootBucketedLru<MemoryCacheRow>(CAPACITY);
    for (const row of rows(1000)) cache.set(row);
    expect(cache.rootCount).toBe(1000);

    for (const row of rows(1000)) cache.delete(row.root, row.file);

    expect(cache.size).toBe(0);
    expect(cache.rootCount).toBe(0);
  });

  it("keeps no bucket for a root that clearRoot emptied", () => {
    const cache = new RootBucketedLru<MemoryCacheRow>(CAPACITY);
    for (const row of rows(1000)) cache.set(row);

    for (const row of rows(1000)) cache.clearRoot(row.root);

    expect(cache.size).toBe(0);
    expect(cache.rootCount).toBe(0);
  });

  it("keeps no bucket for a root whose only row was evicted", () => {
    const cache = new RootBucketedLru<MemoryCacheRow>(2);
    for (const row of rows(1000)) cache.set(row);

    expect(cache.size).toBe(2);
    expect(cache.rootCount).toBe(2);
    expect(cache.files("/root-0")).toEqual([]);
    expect(cache.files("/root-999")).toEqual(["/files/only.ts"]);
  });

  it("keeps the bucket of a root that still has a row", () => {
    const cache = new RootBucketedLru<MemoryCacheRow>(CAPACITY);
    cache.set({ root: "/root", file: "/files/a.ts" });
    cache.set({ root: "/root", file: "/files/b.ts" });

    cache.delete("/root", "/files/a.ts");

    expect(cache.rootCount).toBe(1);
    expect(cache.files("/root")).toEqual(["/files/b.ts"]);
  });
});

// A build of root R must neither list, retire nor clear the rows of the root `R::b`, whatever it did to R's files.
describe("memory module cache rows of a colliding root across build steps", () => {
  const ENTRY_RANGE = { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } };

  function decoyModule(file: string): ModuleIndex {
    return {
      file,
      exports: [],
      imports: [],
      locals: [{ file, localName: "decoy", kind: SymbolKind.Variable, range: ENTRY_RANGE }],
    };
  }

  /** The modules and graph edges of an index as comparable text. */
  function indexFacts(index: ProjectIndex): string {
    const replacer = (_key: string, value: unknown): unknown => {
      if (value instanceof Map) return [...value.entries()].sort(([x], [y]) => String(x).localeCompare(String(y)));
      if (value instanceof Set) return [...value].sort();
      return value;
    };
    const modules = [...index.byFile.entries()].sort(([x], [y]) => x.localeCompare(y));
    const edges = index.graph.edges.map((edge) => JSON.stringify(edge, replacer)).sort();
    return JSON.stringify({ modules, edges }, replacer);
  }

  it("keeps the other root's rows, lists none of them, and matches a cold build at every step", async () => {
    const root = await mkTmpDir("dg-memory-root-steps-");
    const cacheDir = await mkTmpDir("dg-memory-root-steps-cache-");
    const other = `${normalizePath(root)}::b`;
    const decoyFile = normalizePath(path.join(root, "a.ts"));
    const seeds = [
      { file: "/files/f.ts", sig: "sig-f" },
      { file: "/files/f.cs", sig: "sig-f-cs" },
      { file: decoyFile, sig: "sig-decoy" },
    ];
    const memory = { cache: "memory", cacheDir } as const;
    const disk = { cache: "disk", cacheDir } as const;
    const off = { cache: "off", cacheDir } as const;
    const write = (rel: string, text: string) => fsp.writeFile(path.join(root, rel), text, "utf8");
    const remove = (rel: string) => fsp.rm(path.join(root, rel));
    const rename = (from: string, to: string) => fsp.rename(path.join(root, from), path.join(root, to));
    const libText = "namespace Demo { public class Lib { public static int V() => 1; } }\n";
    const bText = 'import { a, helper } from "./a";\nexport const b = a + helper();\n';
    const aText = "export const a = 1;\nexport function helper(): number { return a; }\n";
    const listed = ["a.ts", "Use.cs"].map((rel) => path.join(root, rel));

    const steps: {
      name: string;
      mutate?: () => Promise<void>;
      warm: () => Promise<ProjectIndex>;
      cold: () => Promise<ProjectIndex>;
    }[] = [];
    const full = { warm: () => buildProjectIndex(root, memory), cold: () => buildProjectIndex(root, off) };
    steps.push({ name: "first build", ...full });
    steps.push({ name: "no-change rebuild", ...full });
    steps.push({ name: "edit a.ts", mutate: () => write("a.ts", `${aText}export const extra = 3;\n`), ...full });
    steps.push({ name: "delete b.ts", mutate: () => remove("b.ts"), ...full });
    steps.push({ name: "restore b.ts", mutate: () => write("b.ts", bText), ...full });
    steps.push({ name: "rename a.ts to a2.ts", mutate: () => rename("a.ts", "a2.ts"), ...full });
    steps.push({ name: "rename a2.ts back", mutate: () => rename("a2.ts", "a.ts"), ...full });
    steps.push({ name: "delete Lib.cs", mutate: () => remove("Lib.cs"), ...full });
    steps.push({ name: "restore Lib.cs", mutate: () => write("Lib.cs", libText), ...full });
    steps.push({
      name: "explicit file list",
      warm: () => buildProjectIndexFromFiles(root, listed, memory),
      cold: () => buildProjectIndexFromFiles(root, listed, off),
    });
    steps.push({
      name: "incremental build",
      warm: () => buildProjectIndexIncremental(root, memory),
      cold: () => buildProjectIndex(root, off),
    });
    steps.push({
      name: "disk-mode build, which closes the root's memory rows",
      warm: () => buildProjectIndex(root, disk),
      cold: () => buildProjectIndex(root, off),
    });

    try {
      await write("a.ts", aText);
      await write("b.ts", bText);
      await write("Lib.cs", libText);
      await write("Use.cs", "using Demo;\nclass Use { int M() => Lib.V(); }\n");

      for (const step of steps) {
        await step.mutate?.();
        for (const { file, sig } of seeds) writeToCache(other, file, sig, decoyModule(file), MEMORY);

        const warm = await step.warm();
        const cold = await step.cold();

        expect([step.name, listMemoryCachedModuleFiles(other).sort()]).toEqual([
          step.name,
          seeds.map((s) => s.file).sort(),
        ]);
        expect([step.name, seeds.filter((s) => peekCachedModule(other, s.file, MEMORY)?.sig === s.sig).length]).toEqual(
          [step.name, seeds.length],
        );
        expect([step.name, listMemoryCachedModuleFiles(root).filter((file) => file.includes("::"))]).toEqual([
          step.name,
          [],
        ]);
        expect([
          step.name,
          [...warm.byFile.values()].some((mod) => mod.locals.some((l) => l.localName === "decoy")),
        ]).toEqual([step.name, false]);
        expect([step.name, indexFacts(warm) === indexFacts(cold)]).toEqual([step.name, true]);
      }

      // Closing the real root clears its rows and leaves the other root's.
      writeToCache(root, decoyFile, "sig-root", decoyModule(decoyFile), MEMORY);
      closeDiskCacheDatabase(root, MEMORY);
      expect(listMemoryCachedModuleFiles(root)).toEqual([]);
      expect(listMemoryCachedModuleFiles(other).sort()).toEqual(seeds.map((s) => s.file).sort());
    } finally {
      closeDiskCacheDatabase(root, disk);
      await fsp.rm(root, { recursive: true, force: true });
      await fsp.rm(cacheDir, { recursive: true, force: true });
    }
  });
});
