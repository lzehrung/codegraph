import { spawnSync } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTempRootRegistry } from "./helpers/filesystem.js";

const temps = createTempRootRegistry();
const AUDIT_SCRIPT = path.resolve("scripts/graph-dependency-audit.mjs");
const FIXTURES = "tests/fixtures/graph-dependency-audit";
const PROBES = `${FIXTURES}/review-probes.ts`;
const TABLE = `${FIXTURES}/table.ts`;
const NOT_SITES = `${FIXTURES}/not-sites.ts`;
const CLASS_STATE = `${FIXTURES}/class-state.ts`;
const TABLE_SITE = "const ownerTables = new WeakMap<ProjectIndex, Map<string, string>>();";

afterEach(async () => {
  await temps.cleanup();
});

async function registryFile(registry: unknown): Promise<string> {
  const root = await temps.create("codegraph-graph-deps-");
  const file = path.join(root, "registry.json");
  await fsp.writeFile(file, JSON.stringify(registry));
  return file;
}

function audit(...args: string[]): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [AUDIT_SCRIPT, ...args], { encoding: "utf8", windowsHide: true });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** `kind:line` of every site the audit lists in `file`. */
function listedSites(file: string): string[] {
  const result = audit("--list", "--files", file);
  expect(result.status).toBe(0);
  return result.output
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [kind, location] = line.split("\t");
      return `${kind}:${location?.slice(location.lastIndexOf(":") + 1)}`;
    });
}

describe("graph dependency registry audit", () => {
  it("finds every per-index cache, module state, scan, file-graph read, and disk read in the review probes", () => {
    expect(listedSites(PROBES)).toEqual([
      // A1: a Map field hung on the index, filled lazily, and a scan of `index.modules`.
      "per-index-cache:10",
      "module-scan:14",
      "per-index-cache:15",
      // A2: a WeakMap field hung on the index, and a spread of `byFile.keys()`.
      "per-index-cache:24",
      "module-scan:27",
      "per-index-cache:28",
      // B1: a module-level Map keyed by the index.
      "per-index-cache:34",
      // B2: an annotated WeakMap built with `new WeakMap()`.
      "per-index-cache:45",
      // B3: a WeakMap keyed by the module table, and `Array.from(index.byFile)`.
      "per-index-cache:51",
      "module-scan:55",
      // B4: a module-level cache keyed by the project root, filled from a `for...of` over `byFile`.
      "module-state:62",
      "module-scan:68",
      // C1: a single-slot memo, filled from a scan through `const table = index.byFile`.
      "module-state:75",
      "module-scan:80",
      // C2: a scan through `const { byFile } = index`.
      "module-scan:90",
      // C3: a closure memo, and the scan its callback makes.
      "module-state:96",
      "module-scan:106",
      // D1: `readFile` from `node:fs/promises` and `fs.promises.readFile`.
      "file-system:110",
      "file-system:111",
      // D2: the file graph through a destructured and a differently named binding.
      "file-graph:117",
      "file-graph:121",
    ]);
  });

  it("reports a module-level instance of any class that a function changes, not only a Map or Set", () => {
    expect(listedSites(CLASS_STATE)).toEqual(["module-state:10", "module-state:16"]);
  });

  it("reports nothing for per-call collections, point reads, constant tables, patterns, and disk writes", () => {
    expect(listedSites(NOT_SITES)).toEqual([]);
  });

  it("fails on a per-index table that registers no dependency key", async () => {
    const result = audit("--check", "--files", TABLE, "--registry", await registryFile({ sites: [] }));
    expect(result.status).toBe(1);
    expect(result.output).toContain(`unregistered per-index-cache site: ${TABLE}:3`);
  });

  it("passes once the table names its key, and fails again on a stale, keyless, or unknown-family entry", async () => {
    const entry = { file: TABLE, kind: "per-index-cache", site: TABLE_SITE };
    const registered = { sites: [{ ...entry, key: "family:csharp", reason: "Read only by C# units." }] };
    expect(audit("--check", "--files", TABLE, "--registry", await registryFile(registered)).status).toBe(0);

    const stale = audit("--check", "--files", NOT_SITES, "--registry", await registryFile(registered));
    expect(stale.status).toBe(1);
    expect(stale.output).toContain("stale registry entry");

    const keyless = { sites: [{ ...entry, key: "later", reason: "unknown" }] };
    const keylessResult = audit("--check", "--files", TABLE, "--registry", await registryFile(keyless));
    expect(keylessResult.status).toBe(1);
    expect(keylessResult.output).toContain("without a known key kind");

    // TypeScript units record every read by key: no language-wide key exists for them.
    const unknownFamily = { sites: [{ ...entry, key: "family:typescript", reason: "unknown" }] };
    const familyResult = audit("--check", "--files", TABLE, "--registry", await registryFile(unknownFamily));
    expect(familyResult.status).toBe(1);
    expect(familyResult.output).toContain('names family "typescript"');

    const listed = { sites: [{ ...entry, key: "family:csharp,jvm", reason: "The asking file's family." }] };
    expect(audit("--check", "--files", TABLE, "--registry", await registryFile(listed)).status).toBe(0);
  });

  it("accepts the repository registry", () => {
    expect(audit("--check").status).toBe(0);
  });
});
