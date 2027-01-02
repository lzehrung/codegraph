/** PHP projects as a user of the library sees them. PHP itself ran each program and said which declaration answers. */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildProjectIndex,
  buildProjectIndexFromFiles,
  buildProjectIndexIncremental,
  findReferences,
  goToDefinition,
  listSymbols,
  type BuildOptions,
  type ProjectIndex,
} from "../src/index.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

const BUILD: BuildOptions = { cache: "off", threads: 2, useNativeWorkers: false, logLevel: "silent" };
const FILES = {
  "composer.json": '{"autoload": {"psr-4": {"App\\\\": "src/"}}}\n',
  "src/Row.php":
    "<?php\nnamespace App;\nclass Row {\n  public ?Row $next = null;\n  public function read(): void {}\n}\n",
  "src/go.php": "<?php\nnamespace App;\nfunction go(Row $row): void { $row->next->read(); }\n",
  "bin/tool": "#!/usr/bin/env php\n<?php\nuse App\\Row;\n(new Row)->read();\n",
  "bin/other": "#!/bin/sh\nphp bin/tool\n",
};

let root = "";

beforeEach(async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  root = await createTempProjectRoot(
    "cg-rust-php-",
    Object.entries(FILES).map(([file, contents]) => ({ path: file, contents })),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const at = (file: string): string => normalizePath(path.join(root, file));
const has = (index: ProjectIndex, file: string): boolean => index.byFile.has(fileIdentityKey(at(file)));

/** The file and line that the last word of this spelling on a line leads to. */
async function targetOf(index: ProjectIndex, file: string, line: number, name: string): Promise<string> {
  const text = await fsp.readFile(at(file), "utf8");
  const column = text.split("\n")[line - 1]!.lastIndexOf(name) + 1;
  const found = await goToDefinition(index, { file: at(file), line, column });
  if (found.status !== "ok") return found.status;
  return `${normalizePath(path.relative(root, found.definition.file))}:${found.definition.range.start.line}`;
}

describe("PHP in the Rust engine", () => {
  it("reads scripts without an ending, and finds classes where Composer looks for them", async () => {
    const index = await buildProjectIndex(root, BUILD);
    expect(index.buildReport?.engine?.families.php).toEqual({ engine: "rust", files: 3 });
    expect(await targetOf(index, "src/go.php", 3, "read")).toBe("src/Row.php:5");
    expect(await targetOf(index, "bin/tool", 4, "read")).toBe("src/Row.php:5");
    expect(has(index, "bin/other")).toBe(false);
    const read = index.byFile.get(fileIdentityKey(at("src/Row.php")))!.locals.find((def) => def.localName === "read")!;
    const uses = await findReferences(index, { def: read });
    if (uses.status !== "ok") throw new Error(uses.reason);
    expect(uses.referenceCoverage.state).toBe("complete");
    expect(uses.references.map(({ file, range }) => `${path.basename(file)}:${range.start.line}`).sort()).toEqual([
      "Row.php:5",
      "go.php:3",
      "tool:4",
    ]);

    await fsp.writeFile(at("composer.json"), '{"autoload": {"psr-4": {"Other\\\\": "src/"}}}\n');
    const moved = await buildProjectIndex(root, BUILD);
    expect(await targetOf(moved, "src/go.php", 3, "Row")).toBe("not_found");
  });

  it.each(["off", "memory", "disk"] as const)("follows the first line of a script (%s cache)", async (cache) => {
    const text = await fsp.readFile(at("bin/tool"), "utf8");
    const isRead = async (engine = "rust"): Promise<boolean> => {
      vi.stubEnv("CODEGRAPH_ENGINE", engine);
      const index = await buildProjectIndexIncremental(root, { ...BUILD, cache });
      const listed = await buildProjectIndexFromFiles(root, [at("bin/tool"), at("src/Row.php")], BUILD);
      expect(listSymbols(index, { file: at("src/Row.php") }).map(({ name }) => name)).toContain("Row");
      expect(!!listed.byFile.get(fileIdentityKey(at("bin/tool")))?.imports.length).toBe(has(index, "bin/tool"));
      return has(index, "bin/tool");
    };
    expect(await isRead()).toBe(true);
    await fsp.writeFile(at("bin/tool"), text.replace("env php", "env sh"));
    expect(await isRead()).toBe(false);
    await fsp.writeFile(at("bin/tool"), text);
    expect(await isRead()).toBe(true);
    // The older rules never read such a file.
    expect(await isRead("typescript")).toBe(false);
  });

  it("lists a class, a function and a constant that clauses call by one name as three imports", async () => {
    await fsp.writeFile(
      at("src/three.php"),
      "<?php\nnamespace Kit;\nuse App\\Row as Same;\nuse function App\\go as Same;\nuse const App\\SIZE as Same;\n",
    );
    const index = await buildProjectIndex(root, BUILD);
    const entries = listSymbols(index, { file: at("src/three.php"), includeImports: true });
    const ids = entries.filter(({ name, kind }) => name === "Same" && kind === "import").map(({ id }) => id);
    expect(ids.map((id) => id.slice(id.lastIndexOf(":") + 1)).sort()).toEqual(["class", "const", "function"]);
  });
});
