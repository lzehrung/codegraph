import fsp from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { baselineFor, checkBaseline, collectSites } from "../scripts/path-identity-inventory.mjs";
import type { Site } from "../scripts/path-identity-inventory.mjs";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";

const roots = createTempRootRegistry();
const baselineFile = "scripts/path-identity-baseline.json";

async function write(root: string, file: string, source: string): Promise<void> {
  const target = path.join(root, file);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(target, source);
}

const sources = {
  "src/util/paths.ts": `
    import fs from "node:fs";
    export function fileIdentityKey(file: string): string { return file; }
    export function physical(file: string): string { return fs.realpathSync.native(file); }
    export function isOutsideRelativePath(relativePath: string): boolean { return relativePath.startsWith("../"); }
  `,
  "src/util/lru-map.ts": `
    export function lruMapSet<K, V>(map: Map<K, V>, key: K, value: V) { map.set(key, value); }
  `,
  "src/reexports.ts": `
    export { realpath as fromDisk } from "node:fs/promises";
    export { fileIdentityKey as keyForFile } from "./util/paths.js";
  `,
  "src/indexer/build-cache/probe.ts": `
    import fs from "node:fs";
    import { posix } from "node:path";
    import { fromDisk, keyForFile } from "../../reexports.js";
    import * as reexports from "../../reexports.js";
    import { lruMapSet as writeCache } from "../../util/lru-map.js";
    type AbsolutePath = string & { readonly absolute: unique symbol };
    type Table = Map<string, number>;
    type Index = { byFile: Table; parsed?: Table; graph: { nodes: Table } };
    const extension = (input: string) => posix.extname(input);
    const impostor = { realpath: (file: string) => file };
    function fileIdentityKey(input: string) { return input; }
    export async function probe(index: Index, root: string, file: string, boundary: AbsolutePath) {
      let alias: string;
      [alias] = [posix.resolve(root, file)];
      const { input: other } = { input: await fromDisk(file) }; // direct-realpath
      const across = () => alias;
      const options = { sensitivity: "base" } as const;
      across().toLowerCase(); // path-case
      alias.toUpperCase(); // path-case
      alias.localeCompare(other, undefined, options); // path-case
      alias.localeCompare(other);
      extension(alias).toLowerCase();
      posix.extname(file).toUpperCase();
      impostor.realpath(file);
      alias === other; // absolute-equality
      across() !== boundary; // absolute-equality
      let current = posix.resolve(root);
      const parent = posix.dirname(current);
      parent === current;
      current = posix.resolve(root, file);
      parent === current; // absolute-equality
      reexports.fromDisk(file); // direct-realpath
      fs["realpathSync"]["native"](root); // direct-realpath
      fs.promises.realpath(root); // direct-realpath
      fs.realpathSync.native(root); // direct-realpath
      const { realpathSync } = fs;
      const { native: physical } = realpathSync;
      physical(root); // direct-realpath
      const resolveAlias = fs.realpathSync;
      resolveAlias(root); // direct-realpath
      alias.startsWith(root); // manual-containment
      alias.startsWith(root + posix.sep); // manual-containment
      posix.relative(root, file).startsWith(".."); // manual-containment
      file.startsWith(".git");
      const rawMap = new Map([[alias, 0]]); // raw-path-key
      const rawSet = new Set([file]); // raw-path-key
      const setAlias: Set<string> = rawSet;
      setAlias.add(alias); // raw-path-key
      rawMap.set(file, 1); // raw-path-key
      rawMap.get(file); // raw-path-key
      rawMap.set(keyForFile(file), 2);
      new Map([[keyForFile(file), 0]]);
      new Set([keyForFile(file)]);
      const record: Record<string, number> = { [file]: 0 }; // raw-path-key
      record[alias] = 3; // raw-path-key
      record[keyForFile(file)] = 4;
      Object.fromEntries([[file, 0]]); // raw-path-key
      Object.fromEntries([[keyForFile(file), 0]]);
      writeCache(rawMap, alias, 5); // raw-path-key
      writeCache(rawMap, keyForFile(file), 6);
      const cache: { get: (key: string) => number; set: (key: string, value: number) => void } = {
        get: () => 1, set: () => {},
      };
      cache.get(file); // raw-path-key
      cache.get(keyForFile(file));
      index.byFile.get(file); // by-file-key
      index.byFile.get(/* Same operation, different trivia. */ file); // by-file-key
      const { byFile: table, parsed, graph: { nodes: graphTable } } = index;
      const makeKey = keyForFile;
      const key = makeKey(file);
      table.set( // by-file-key
        file,
        makeKey(file).length,
      );
      table.set(key, 2);
      parsed?.get(fileIdentityKey(file)); // parsed-key
      let reassigned = key;
      reassigned = file;
      parsed?.get(reassigned); // parsed-key
      parsed?.get(key);
      graphTable.delete(file); // graph-node-key
      graphTable.delete(key);
      {
        const key = file;
        table.get(key); // by-file-key
      }
    }
  `,
  "src/indexer/spellings.ts": `
    import fs from "node:fs";
    export function register(file: string, relativePath: string, index: { byFile: Map<string, string> }, fileKey: string) {
      const bySpelling = new Map<string, string>();
      // path-identity: spelling -- Retain distinct display spellings in the memo.
      bySpelling.set(file, relativePath);
      bySpelling.get(file); // raw-path-key
      // path-identity: file-key -- The caller passes an existing index key.
      index.byFile.get(fileKey);
      // path-identity: physical -- Git authority is checked against the resolved file.
      fs.realpathSync(file);
      // path-identity: relative -- The wire table stores scope-relative keys.
      return { [relativePath]: file };
    }
    export const example = \`
      // path-identity: not-an-annotation -- This is example text.
    \`;
  `,
  "src/first-party.js": `
    import { realpathSync as canonical } from "fs";
    canonical("/project/file.ts"); // direct-realpath
    export function outsideIndexer(path) { return new Set([path]); }
  `,
  "src/viewer/vendor/third-party.js": `
    import { realpathSync } from "node:fs";
    realpathSync("/project/file.ts");
  `,
};

let inventory: Site[];
let annotationCounts: Record<string, number>;
beforeAll(async () => {
  const root = await roots.create("codegraph-path-inventory-");
  await Promise.all([
    write(
      root,
      "tsconfig.json",
      JSON.stringify({
        extends: path.resolve("tsconfig.json"),
        compilerOptions: { typeRoots: [path.resolve("node_modules/@types")] },
      }),
    ),
    ...Object.entries(sources).map(([file, contents]) => write(root, file, contents)),
  ]);
  const result = collectSites(root);
  inventory = result.sites;
  annotationCounts = result.annotations;
});

afterAll(async () => {
  await roots.cleanup();
});

function occurrences(rule: string): string[] {
  return inventory.filter((site) => site.rule === rule).map(({ file, line }) => `${file}:${line}`);
}

function marked(rule: string): string[] {
  return Object.entries(sources).flatMap(([file, text]) =>
    text.split("\n").flatMap((line, index) => (line.endsWith(`// ${rule}`) ? [`${file}:${index + 1}`] : [])),
  );
}

function duplicateSites() {
  return inventory.filter((site) => site.rule === "by-file-key").slice(0, 2);
}

async function writeBaseline(root: string, sites: Site[]): Promise<string> {
  const text = JSON.stringify(baselineFor(sites), null, 2) + "\n";
  await write(root, baselineFile, text);
  return text;
}

function commitBase(root: string, baseRef: string): void {
  runGit(root, ["init", "-q"]);
  runGit(root, ["add", "-A"]);
  runGit(root, ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=.git/no-hooks", "commit", "-qm", "Base"]);
  runGit(root, ["update-ref", `refs/remotes/origin/${baseRef}`, "HEAD"]);
}

describe("path identity inventory", () => {
  it.each([
    "path-case",
    "absolute-equality",
    "direct-realpath",
    "manual-containment",
    "raw-path-key",
    "by-file-key",
    "parsed-key",
    "graph-node-key",
  ])("reports only the marked %s sites", (rule) => {
    expect(occurrences(rule).sort()).toEqual(marked(rule).sort());
  });

  it("accepts a declared identity for exactly the next site and counts each kind", () => {
    expect(annotationCounts).toEqual({ spelling: 1, "file-key": 1, physical: 1, relative: 1 });
    const findings = inventory.filter((site) => site.file === "src/indexer/spellings.ts");
    expect(findings.map((site) => site.rule)).toEqual(["raw-path-key"]);
  });

  it.each([
    ["unknown -- use a name", "file.toLowerCase();", /Unknown path identity kind/],
    ["spelling", "file.toLowerCase();", /require a nonempty reason/],
    ["spelling --   ", "file.toLowerCase();", /require a nonempty reason/],
    ["spelling -- site removed", "", /Stale path identity annotation/],
    [
      "spelling -- two sites",
      "file.toLowerCase(); file.toUpperCase();",
      /Put each flagged path identity site on its own line/,
    ],
  ])("rejects invalid declarations: %s", async (declaration, operation, error) => {
    const root = await roots.create("codegraph-path-declaration-");
    await write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { noLib: true, types: [] } }));
    await write(
      root,
      "src/indexer/probe.ts",
      `function probe(file: string) {\n// path-identity: ${declaration}\n${operation}}\n`,
    );
    expect(() => collectSites(root)).toThrow(error);
  });

  it("keeps multiplicity when two uses differ only in trivia", () => {
    const [site, ...extra] = baselineFor(duplicateSites()).sites;
    expect({ count: site.count, extra }).toEqual({ count: 2, extra: [] });
  });

  it("rejects new sites, even when asked to regenerate", async () => {
    const root = await roots.create("codegraph-path-additions-");
    const [existing] = duplicateSites();
    const before = await writeBaseline(root, [existing]);
    const sites = [...duplicateSites(), ...inventory.filter((site) => site.rule === "graph-node-key")];
    for (const regenerate of [false, true]) {
      expect(() => checkBaseline(root, sites, { write: regenerate })).toThrow(/New path identity sites:/);
      expect(await fsp.readFile(path.join(root, baselineFile), "utf8")).toBe(before);
    }
  });

  it("requires stale entries to be removed and regeneration only shrinks counts or entries", async () => {
    const root = await roots.create("codegraph-path-stale-");
    const [remaining] = duplicateSites();
    const expected = await writeBaseline(root, [remaining]);
    await writeBaseline(root, [...duplicateSites(), ...inventory.filter((site) => site.rule === "parsed-key")]);
    expect(() => checkBaseline(root, [remaining])).toThrow(/Stale path identity baseline entries:/);
    checkBaseline(root, [remaining], { write: true });
    checkBaseline(root, [remaining]);
    expect(await fsp.readFile(path.join(root, baselineFile), "utf8")).toBe(expected);
  });

  it("does not create a missing baseline during regeneration", async () => {
    const root = await roots.create("codegraph-path-missing-");
    expect(() => checkBaseline(root, duplicateSites(), { write: true })).toThrow(
      /regeneration cannot create a baseline/,
    );
  });

  it("rejects a baseline increase compared with the pull request base", async () => {
    const root = await roots.create("codegraph-path-ci-");
    const [existing] = duplicateSites();
    await writeBaseline(root, [existing]);
    commitBase(root, "integration");
    const changed = await writeBaseline(root, duplicateSites());
    checkBaseline(root, duplicateSites());
    expect(() => checkBaseline(root, duplicateSites(), { baseRef: "integration" })).toThrow(
      /Path identity baseline exceeds origin\/integration/,
    );
    expect(await fsp.readFile(path.join(root, baselineFile), "utf8")).toBe(changed);
  });

  it("allows the first baseline only when src matches the base branch", async () => {
    const root = await roots.create("codegraph-path-introduction-");
    const file = "src/indexer/probe.ts";
    const source = "index.byFile.get(file);\n";
    await write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { noLib: true, types: [] } }));
    await write(root, file, source);
    commitBase(root, "main");
    const { sites } = collectSites(root);
    expect(sites.map((site) => site.rule)).toEqual(["by-file-key"]);
    await writeBaseline(root, sites);
    checkBaseline(root, sites, { baseRef: "main" });
    await write(root, file, source.repeat(2));
    const { sites: added } = collectSites(root);
    await writeBaseline(root, added);
    expect(() => checkBaseline(root, added, { baseRef: "main" })).toThrow(/Cannot introduce .* with src\/ changes/);
    expect(() => checkBaseline(root, added, { write: true, bootstrap: true })).toThrow(
      /Cannot introduce .* with src\/ changes/,
    );
  });

  it("bootstraps additions only before adoption on the base branch", async () => {
    const root = await roots.create("codegraph-path-bootstrap-");
    await write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { noLib: true, types: [] } }));
    await write(root, "src/indexer/probe.ts", "index.byFile.get(file);\n".repeat(2));
    commitBase(root, "main");
    const { sites } = collectSites(root);
    await writeBaseline(root, sites.slice(0, 1));
    expect(() => checkBaseline(root, sites, { write: true })).toThrow(/New path identity sites:/);
    checkBaseline(root, sites, { write: true, bootstrap: true });
    const file = path.join(root, baselineFile);
    const bootstrapped = await fsp.readFile(file, "utf8");
    expect(bootstrapped).toBe(JSON.stringify(baselineFor(sites), null, 2) + "\n");
    commitBase(root, "main");
    expect(() => checkBaseline(root, sites, { write: true, bootstrap: true })).toThrow(
      /Cannot bootstrap: origin\/main already has a path identity baseline/,
    );
    expect(await fsp.readFile(file, "utf8")).toBe(bootstrapped);
  });
});
