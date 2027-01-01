import { afterAll, beforeAll, describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import fsp from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { textGrep } from "../src/index.js";
import { isCliDiscoveryRelativePathInside } from "../src/cli.js";
import { getSkillTargetDirForAgent, type SkillInstallAgent } from "../src/installer/skill-paths.js";
import { byEngine, cacheFolder } from "./helpers/engine.js";
import packageJson from "../package.json" with { type: "json" };
import { runGit as git } from "./helpers/git.js";
import { captureCli, runCliOrThrow, runTsxScriptOrThrow } from "./helpers/cli.js";
import {
  copyFixtureSubset,
  createTempProjectRoot,
  createTwoCommitCycleProject,
  mkTmpDir,
  readOnlySamplePath,
} from "./helpers/filesystem.js";
import { decompactFileGraph, type CompactFileGraphPayload } from "./helpers/compact-graph.js";
import { cacheRoot } from "../src/indexer/build-cache/location.js";
import { clearMemoryCache } from "../src/indexer/build-cache.js";

const sourceCliPath = path.resolve(process.cwd(), "src", "cli.ts");

let samplesRoot = "";
let tsRoot = "";
let sampleRoot = "";

beforeAll(async () => {
  samplesRoot = await mkTmpDir("dg-cli-samples-");
  await copyFixtureSubset(readOnlySamplePath(), samplesRoot, { subset: ["typescript"] });
  tsRoot = normalize(path.join(samplesRoot, "typescript"));
  sampleRoot = tsRoot;
});

afterAll(async () => {
  if (process.env.CODEGRAPH_KEEP_FIXTURE_TEMP === "1") {
    console.error(`Retained fixture copy: ${samplesRoot}`);
  } else {
    await fsp.rm(samplesRoot, { recursive: true, force: true });
  }
});

async function runCliCommand(args: string[], input?: string): Promise<string> {
  const result = await runCliCommandDetailed(args, input);
  return result.stdout;
}

async function runCliCommandDetailed(
  args: string[],
  input?: string,
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = {},
): Promise<{ stdout: string; stderr: string }> {
  if (input === undefined && !Object.keys(env).length) {
    return await runCliInProcess(args, cwd);
  }
  return await runTsxScriptOrThrow(
    sourceCliPath,
    args,
    {
      cwd,
      env,
      stdin: input,
    },
    "codegraph CLI",
  );
}

async function runCliInProcess(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  return await runCliOrThrow(args, { cwd });
}

async function runCliWithExit(
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string; exitCode: number | undefined }> {
  return await captureCli(args, { cwd });
}

function normalize(p: string): string {
  return p.replace(/\\/g, "/");
}

function isSorted(xs: string[]): boolean {
  for (let i = 1; i < xs.length; i++) {
    if (xs[i - 1]! > xs[i]!) return false;
  }
  return true;
}

function skillInstallTarget(rootDir: string): string {
  return path.join(rootDir, "skills", "codegraph");
}

describe("CLI regressions", () => {
  // Read-only source samples are copied once because CLI commands default to disk caching.

  it("treats Windows cross-drive relative paths as outside CLI discovery roots", () => {
    expect(isCliDiscoveryRelativePathInside("src/app.ts")).toBe(true);
    expect(isCliDiscoveryRelativePathInside("../outside.ts")).toBe(false);
    expect(isCliDiscoveryRelativePathInside("D:\\outside\\file.ts")).toBe(false);
    expect(isCliDiscoveryRelativePathInside("D:/outside/file.ts")).toBe(false);
  });

  it("graph defaults to Mermaid and --json returns the structured graph", async () => {
    const pretty = await runCliCommand(["graph", "--root", samplesRoot, tsRoot]);
    const stdout = await runCliCommand(["graph", "--json", "--root", samplesRoot, tsRoot]);

    expect(pretty).toMatch(/^flowchart LR/m);
    const graph = JSON.parse(stdout) as { files: string[]; fileEdges: unknown[] };
    expect(Array.isArray(graph.files)).toBe(true);
    expect(Array.isArray(graph.fileEdges)).toBe(true);
    const tsRootNorm = `${normalize(tsRoot)}/`;
    for (const n of graph.files) {
      expect(normalize(n).startsWith(tsRootNorm)).toBe(true);
    }
  });

  it("graph --json is compact (index-based) by default with no flag needed", async () => {
    const stdout = await runCliCommand(["graph", "--json", "--root", samplesRoot, tsRoot]);

    const graph = JSON.parse(stdout) as {
      files: string[];
      fileEdges: Array<{ from: number; to: { type: string; path?: number } }>;
    };
    expect(graph.files.length).toBeGreaterThan(0);
    const fileEdge = graph.fileEdges.find((edge) => edge.to.type === "file");
    expect(fileEdge).toBeDefined();
    expect(typeof fileEdge?.from).toBe("number");
    expect(typeof fileEdge?.to.path).toBe("number");
  });

  it("graph rejects the removed --compact-json flag", async () => {
    await expect(
      runCliCommandDetailed(["graph", "--json", "--compact-json", "--root", samplesRoot, tsRoot]),
    ).rejects.toThrow("Unknown option for graph: --compact-json");
  });

  it("review defaults to HEAD..WORKTREE when no explicit range is passed", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-review-default-range-"));
    try {
      git(root, ["init"]);
      await fsp.writeFile(path.join(root, "auth.ts"), "export function authorize() { return false; }\n", "utf8");
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);
      await fsp.writeFile(path.join(root, "auth.ts"), "export function authorize() { return true; }\n", "utf8");

      const stdout = await runCliCommand(["review", "--root", root, "--json"]);
      const report = JSON.parse(stdout) as {
        base?: string;
        head?: string;
        status?: string;
        changedFiles?: Array<{ file?: string }>;
      };

      expect(report.base).toBe("HEAD");
      expect(report.head).toBe("WORKTREE");
      expect(report.status).toBe("ok");
      expect(report.changedFiles).toContainEqual(expect.objectContaining({ file: "auth.ts" }));
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("graph JSON can include isolated SQL artifacts", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cli-sql-"));
    await fsp.mkdir(path.join(root, "db"), { recursive: true });
    await fsp.writeFile(path.join(root, "db", "schema.sql"), "CREATE TABLE users (id integer);\n", "utf8");

    const stdout = await runCliCommand(["graph", "--stdout", "--root", root, "--sql-artifacts", "--json"]);
    const graph = JSON.parse(stdout) as {
      fileEdges: unknown[];
      sqlArtifacts?: { nodes: Array<{ kind: string; name?: string }> };
    };

    expect(graph.fileEdges).toEqual([]);
    expect(graph.sqlArtifacts?.nodes).toContainEqual(
      expect.objectContaining({ kind: "sql_table_candidate", name: "users" }),
    );
  });

  // `.ddl`, `.pgsql`, and `.mysql` are built-in SQL extensions and `.psql` is a `languages.extensions` mapping.
  // `.sql` is the control.
  describe.each([
    { ext: ".sql" },
    { ext: ".ddl" },
    { ext: ".pgsql" },
    { ext: ".mysql" },
    { ext: ".psql", languageExtensions: { ".psql": "sql" } },
  ])("SQL schema in a $ext file", ({ ext, languageExtensions }) => {
    async function withSqlRoot(run: (root: string) => Promise<void>): Promise<void> {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cli-sql-ext-"));
      try {
        await fsp.mkdir(path.join(root, "db"), { recursive: true });
        await fsp.writeFile(path.join(root, "db", `schema${ext}`), "CREATE TABLE users (id integer);\n", "utf8");
        await fsp.writeFile(path.join(root, "db", "queries.sql"), "SELECT id FROM users;\n", "utf8");
        if (languageExtensions) {
          await fsp.writeFile(
            path.join(root, "codegraph.config.json"),
            JSON.stringify({ languages: { extensions: languageExtensions } }),
            "utf8",
          );
        }
        await run(root);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    }

    it("graph --sql-artifacts lists the file's statements", async () => {
      await withSqlRoot(async (root) => {
        const stdout = await runCliCommand(["graph", "--stdout", "--root", root, "--sql-artifacts", "--json"]);
        const graph = JSON.parse(stdout) as { sqlArtifacts?: { nodes: Array<{ kind: string; filePath?: string }> } };

        expect(
          graph.sqlArtifacts?.nodes
            .filter((node) => node.kind === "sql_file")
            .map((node) => path.basename(node.filePath ?? ""))
            .sort(),
        ).toEqual(["queries.sql", `schema${ext}`]);
      });
    });

    it("graph builds the file's edge, table symbol, and SQLite export", async () => {
      await withSqlRoot(async (root) => {
        const edges = JSON.parse(await runCliCommand(["graph", "--stdout", "--root", root, "--json"])) as {
          files: string[];
          fileEdges: Array<{ from: number; to: { type: string; path?: number }; raw: string }>;
        };
        const symbols = JSON.parse(
          await runCliCommand(["graph", "--stdout", "--root", root, "--symbols-only", "--json"]),
        ) as { files: string[]; symbols: Array<{ file: number; name: string; kind: string }> };
        const dbPath = path.join(root, "graph.sqlite");
        await runCliCommand(["graph", "--root", root, "--sqlite", dbPath]);
        const exported = JSON.parse(
          await runCliCommand(["sql", "--json", "--db", dbPath, "--query", "SELECT name, kind FROM symbols;"]),
        ) as { rows: unknown[][] };

        expect(
          edges.fileEdges.map((edge) => ({
            from: path.basename(edges.files[edge.from] ?? ""),
            to: path.basename(edges.files[edge.to.path ?? -1] ?? ""),
            raw: edge.raw,
          })),
        ).toEqual([
          {
            from: "queries.sql",
            to: `schema${ext}`,
            raw: byEngine("the text of a SQL dependency", "sql:reads_from:users", "users"),
          },
        ]);
        const columns = byEngine("a column of a SQL table", [], [{ name: "id", kind: "variable" }]);
        const byName = (left: { name: string }, right: { name: string }) => left.name.localeCompare(right.name);
        expect(
          symbols.symbols
            .map((symbol) => ({
              file: path.basename(symbols.files[symbol.file] ?? ""),
              name: symbol.name,
              kind: symbol.kind,
            }))
            .sort(byName),
        ).toEqual([...columns, { name: "users", kind: "table" }].map((each) => ({ file: `schema${ext}`, ...each })));
        expect(exported.rows).toEqual([...columns.map(({ name, kind }) => [name, kind]), ["users", "table"]]);
      });
    });

    it("review lists the statements of the changed schema", async () => {
      await withSqlRoot(async (root) => {
        git(root, ["init"]);
        git(root, ["add", "."]);
        git(root, ["commit", "-m", "base"]);
        await fsp.writeFile(
          path.join(root, "db", `schema${ext}`),
          "CREATE TABLE users (id integer, age integer);\n",
          "utf8",
        );

        const report = JSON.parse(await runCliCommand(["review", "--root", root, "--json"])) as {
          sqlContext?: { entries: Array<{ reason: string; objectName: string | null }> };
        };

        expect(report.sqlContext?.entries).toEqual([
          expect.objectContaining({ reason: "changed_sql_file", objectName: "users" }),
        ]);
      });
    });

    it("goto, refs, and dumpmod resolve the table across files", async () => {
      await withSqlRoot(async (root) => {
        const goto = JSON.parse(
          (await runCliWithExit(["goto", "--json", "db/queries.sql:1:16", "--root", root], root)).stdout,
        ) as { status: string; definition?: { file: string; localName: string } };
        const refs = JSON.parse(
          (await runCliWithExit(["refs", "--json", `db/schema${ext}:1:14`, "--root", root], root)).stdout,
        ) as { status: string; references?: Array<{ file: string }> };
        const dumpmod = JSON.parse(
          (await runCliWithExit(["dumpmod", "--json", `db/schema${ext}`, "--root", root], root)).stdout,
        ) as { locals?: Array<{ name: string; kind: string }> };

        expect(goto.status).toBe("ok");
        expect(normalize(goto.definition?.file ?? "")).toBe(`${normalize(root)}/db/schema${ext}`);
        expect(refs.status).toBe("ok");
        expect(refs.references?.map((reference) => path.basename(reference.file)).sort()).toEqual([
          "queries.sql",
          `schema${ext}`,
        ]);
        const columns = byEngine("a column of a SQL table", [], [expect.objectContaining({ name: "id" })]);
        expect(dumpmod.locals).toEqual([expect.objectContaining({ name: "users", kind: "table" }), ...columns]);
      });
    });
  });

  it("goto, refs, and dumpmod honor languages.extensions for a non-SQL language", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cli-language-extensions-"));
    try {
      await fsp.writeFile(
        path.join(root, "codegraph.config.json"),
        JSON.stringify({ languages: { extensions: { ".es6x": "js" } } }),
        "utf8",
      );
      await fsp.writeFile(path.join(root, "helper.es6x"), "export function helper() { return 1; }\n", "utf8");
      await fsp.writeFile(
        path.join(root, "main.es6x"),
        'import { helper } from "./helper.es6x";\nexport const value = helper();\n',
        "utf8",
      );

      const goto = JSON.parse(
        (await runCliWithExit(["goto", "--json", "main.es6x:2:22", "--root", root], root)).stdout,
      ) as { status: string; definition?: { file: string } };
      const refs = JSON.parse(
        (await runCliWithExit(["refs", "--json", "helper.es6x:1:17", "--root", root], root)).stdout,
      ) as { status: string; references?: Array<{ file: string }> };
      const dumpmod = JSON.parse(
        (await runCliWithExit(["dumpmod", "--json", "helper.es6x", "--root", root], root)).stdout,
      ) as { locals?: Array<{ name: string }> };

      expect(goto.status).toBe("ok");
      expect(normalize(goto.definition?.file ?? "")).toBe(`${normalize(root)}/helper.es6x`);
      expect(refs.status).toBe("ok");
      expect(refs.references?.map((reference) => path.basename(reference.file))).toContain("main.es6x");
      expect(dumpmod.locals).toEqual([expect.objectContaining({ name: "helper" })]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("version prints the package version", async () => {
    const stdout = await runCliCommand(["version"]);
    expect(stdout.trim()).toBe(packageJson.version);
  });

  it("version --json prints package identity", async () => {
    const stdout = await runCliCommand(["version", "--json"]);
    const report = JSON.parse(stdout) as { name?: string; version?: string; packageRoot?: string };

    expect(report.name).toBe(packageJson.name);
    expect(report.version).toBe(packageJson.version);
    expect(report.packageRoot).toBe(normalize(process.cwd()));
  });

  it("--version prints the package version", async () => {
    const stdout = await runCliCommand(["--version"]);
    expect(stdout.trim()).toBe(packageJson.version);
  });

  it("-v prints the package version", async () => {
    const stdout = await runCliCommand(["-v"]);
    expect(stdout.trim()).toBe(packageJson.version);
  });

  it("does not statically load SQLite for version output", async () => {
    const source = await fsp.readFile(sourceCliPath, "utf8");
    const sqliteDriverSource = await fsp.readFile(path.resolve(process.cwd(), "src", "sqlite-driver.ts"), "utf8");

    expect(source).not.toContain('from "./cli/artifact.js"');
    expect(source).not.toContain('from "./cli/graph.js"');
    expect(source).not.toContain('from "./cli/mcp.js"');
    expect(source).not.toContain('from "./cli/sql.js"');
    expect(sqliteDriverSource).not.toMatch(
      /import\s*\{[^}]*\b(?:constants|DatabaseSync)\b[^}]*\}\s*from\s*[\"']node:sqlite[\"']/s,
    );
    expect(sqliteDriverSource).toMatch(/requireNodeModule\(\s*[\"']node:sqlite[\"']\s*\)/);
  });

  it("importing cli.ts as a module does not execute the entrypoint", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-import-"));
    const importerPath = path.join(tmpDir, "import-cli.mjs");
    const sentinel = "cli-import-safe";
    await fsp.writeFile(
      importerPath,
      `import ${JSON.stringify(pathToFileURL(sourceCliPath).href)};\nconsole.log(${JSON.stringify(sentinel)});\n`,
      "utf8",
    );

    const result = await runTsxScriptOrThrow(importerPath, [], {}, "codegraph CLI import");

    expect(result.stdout.trim()).toBe(sentinel);
    expect(result.stderr).not.toContain("Unknown command");
  });

  it("graph supports -o/--output to write JSON to a file", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-out-"));
    const outPath = path.join(tmpDir, "graph.json");
    await runCliCommand(["graph", "--json", "--root", tsRoot, "-o", outPath]);
    const raw = await fsp.readFile(outPath, "utf8");
    const graph = JSON.parse(raw);
    expect(graph.files).toBeInstanceOf(Array);
    expect(graph.fileEdges).toBeInstanceOf(Array);
  });

  it("graph --root on an absolute path writes JSON output and progress to stderr", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-abs-root-"));
    const outPath = path.join(tmpDir, "graph.json");
    const result = await runCliCommandDetailed([
      "graph",
      "--root",
      tsRoot,
      "--json",
      "--symbols-detailed",
      "--progress",
      "--output",
      outPath,
    ]);

    const raw = await fsp.readFile(outPath, "utf8");
    const graph = JSON.parse(raw) as {
      files?: unknown[];
      fileEdges?: unknown[];
      symbols?: unknown[];
      symbolEdges?: unknown[];
    };
    expect(Array.isArray(graph.files)).toBe(true);
    expect(Array.isArray(graph.fileEdges)).toBe(true);
    expect(Array.isArray(graph.symbols)).toBe(true);
    expect(Array.isArray(graph.symbolEdges)).toBe(true);
    expect(result.stderr).toContain("Backend:");
    expect(result.stderr).toContain("[Progress]");
    expect(result.stdout.trim()).toBe("");
  });

  it("direct graph failures append errors to the configured stderr file", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-stderr-file-"));
    await fsp.writeFile(path.join(tmpDir, "main.ts"), "export const value = 1;\n", "utf8");
    const stderrPath = path.join(tmpDir, "codegraph.err");
    const outputPath = path.join(tmpDir, "missing", "codegraph.json");

    try {
      await expect(
        runCliCommandDetailed(
          ["graph", "--root", tmpDir, "--output", outputPath, "--stderr-file", stderrPath],
          undefined,
          tmpDir,
          { CODEGRAPH_FORCE_SPAWN: "1" },
        ),
      ).rejects.toThrow("codegraph CLI failed");

      const stderrLog = await fsp.readFile(stderrPath, "utf8");
      expect(stderrLog).toContain("ENOENT");
      expect(stderrLog).toContain("missing");
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("produces deterministic graph output by default", async () => {
    const jsonArgs = ["graph", "--json", tsRoot];
    const jsonOutputs = await Promise.all([runCliCommand(jsonArgs), runCliCommand(jsonArgs), runCliCommand(jsonArgs)]);
    expect(new Set(jsonOutputs).size).toBe(1);

    const graph = JSON.parse(jsonOutputs[0]) as { files: string[] };
    expect(isSorted(graph.files.map(normalize))).toBe(true);

    for (const args of [
      ["graph", "--mermaid", tsRoot],
      ["graph", "--dot", tsRoot],
    ]) {
      const [first, second] = await Promise.all([runCliCommand(args), runCliCommand(args)]);
      expect(first).toBe(second);
    }
  });

  it("rejects unsupported explicit chunk language overrides", async () => {
    const result = await runCliWithExit(["chunk", "README.md", "--language", "not-a-language"], process.cwd());

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain('Unsupported --language value "not-a-language".');
    expect(result.stderr).toContain("Supported languages:");
  });

  it("chunk detects Zig files by extension", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-zig-chunk-"));
    const filePath = path.join(tmpDir, "main.zig");
    await fsp.writeFile(filePath, "pub fn helper() void {}\n", "utf8");

    const stdout = await runCliCommand([
      "chunk",
      "--json",
      filePath,
      "--root",
      tmpDir,
      "--min-tokens",
      "1",
      "--max-tokens",
      "50",
    ]);
    const chunks = JSON.parse(stdout) as Array<{ languageId?: string; filePath?: string }>;

    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((chunk) => chunk.languageId === "zig")).toBe(true);
    expect(chunks.every((chunk) => chunk.filePath === "main.zig")).toBe(true);
  });

  it("chunk uses semantic chunking for source languages beyond the legacy allowlist", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-go-chunk-"));
    const filePath = path.join(tmpDir, "main.go");
    await fsp.writeFile(filePath, 'package main\n\nfunc helper() string {\n\treturn "ok"\n}\n', "utf8");

    const stdout = await runCliCommand([
      "chunk",
      "--json",
      filePath,
      "--root",
      tmpDir,
      "--min-tokens",
      "1",
      "--max-tokens",
      "50",
    ]);
    const chunks = JSON.parse(stdout) as Array<{ languageId?: string; type?: string; name?: string }>;

    expect(
      chunks.some((chunk) => chunk.languageId === "go" && chunk.type === "function" && chunk.name === "helper"),
    ).toBe(true);
  });

  it("chunk does not parse project config from the current working directory", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-chunk-bad-config-"));
    const filePath = path.join(tmpDir, "main.ts");
    await fsp.writeFile(path.join(tmpDir, "codegraph.config.json"), "{ not valid json", "utf8");
    await fsp.writeFile(filePath, "export function helper() { return 1; }\n", "utf8");

    const stdout = await runCliCommandDetailed(
      ["chunk", "--json", filePath, "--min-tokens", "1", "--max-tokens", "50"],
      undefined,
      tmpDir,
    );
    const chunks = JSON.parse(stdout.stdout) as Array<{ languageId?: string; name?: string }>;

    expect(chunks.some((chunk) => chunk.languageId === "typescript" && chunk.name === "helper")).toBe(true);
  });

  it("unknown commands do not parse project config from the current working directory", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-unknown-bad-config-"));
    await fsp.writeFile(path.join(tmpDir, "codegraph.config.json"), "{ not valid json", "utf8");

    await expect(runCliCommandDetailed(["not-a-codegraph-command"], undefined, tmpDir)).rejects.toThrow(
      /Unknown command "not-a-codegraph-command"\./,
    );
  });

  it("graph honors .gitignore by default and --no-gitignore opts out", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-gitignore-"));
    const srcDir = path.join(tmpDir, "src");
    const keptFile = path.join(srcDir, "main.ts");
    const ignoredFile = path.join(srcDir, "generated.ts");
    await fsp.mkdir(path.dirname(keptFile), { recursive: true });
    await fsp.writeFile(path.join(tmpDir, ".gitignore"), "src/generated.ts\n", "utf8");
    await fsp.writeFile(keptFile, "export const main = 1;\n", "utf8");
    await fsp.writeFile(ignoredFile, "export const generated = 1;\n", "utf8");

    const defaultGraph = JSON.parse(await runCliCommand(["graph", "--root", tmpDir, srcDir, "--json"])) as {
      files: string[];
    };
    expect(defaultGraph.files.map(normalize)).toContain(normalize(keptFile));
    expect(defaultGraph.files.map(normalize)).not.toContain(normalize(ignoredFile));

    const fullGraph = JSON.parse(
      await runCliCommand(["graph", "--root", tmpDir, srcDir, "--json", "--no-gitignore"]),
    ) as {
      files: string[];
    };
    expect(fullGraph.files.map(normalize)).toContain(normalize(ignoredFile));
  });
  it("graph can index sibling child git repositories as one project graph", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-parent-multirepo-"));
    try {
      const repoA = path.join(tmpDir, "billing-service");
      const repoB = path.join(tmpDir, "shared-ui");
      const importerFile = path.join(repoA, "src", "checkout.ts");
      const importedFile = path.join(repoB, "src", "money.ts");
      const ignoredFile = path.join(repoA, "src", "generated.ts");
      const nestedGitFileA = path.join(repoA, ".git", "hooks.ts");
      const nestedGitFileB = path.join(repoB, ".git", "index.ts");

      await fsp.mkdir(path.dirname(nestedGitFileA), { recursive: true });
      await fsp.mkdir(path.dirname(importerFile), { recursive: true });
      await fsp.mkdir(path.dirname(nestedGitFileB), { recursive: true });
      await fsp.mkdir(path.dirname(importedFile), { recursive: true });
      await fsp.writeFile(path.join(repoA, ".gitignore"), "src/generated.ts\n", "utf8");
      await fsp.writeFile(
        importerFile,
        'import { formatMoney } from "../../shared-ui/src/money";\nexport const checkoutTotal = formatMoney(4200);\n',
        "utf8",
      );
      await fsp.writeFile(
        importedFile,
        "export function formatMoney(cents: number) { return `$${cents / 100}`; }\n",
        "utf8",
      );
      await fsp.writeFile(ignoredFile, "export const generated = 1;\n", "utf8");
      await fsp.writeFile(nestedGitFileA, "export const nestedGitHook = 1;\n", "utf8");
      await fsp.writeFile(nestedGitFileB, "export const nestedGitIndex = 1;\n", "utf8");

      const rawGraph = JSON.parse(
        await runCliCommand(["graph", "--root", tmpDir, "billing-service", "shared-ui", "--json"]),
      ) as { files: string[]; fileEdges: CompactFileGraphPayload["fileEdges"] };
      const graph = decompactFileGraph(rawGraph);
      const nodes = graph.nodes.map(normalize);
      const edges = graph.edges.map((edge) => ({
        ...edge,
        from: normalize(edge.from),
        to: edge.to.type === "file" ? { ...edge.to, path: normalize(edge.to.path) } : edge.to,
      }));

      expect(nodes).toContain(normalize(importerFile));
      expect(nodes).toContain(normalize(importedFile));
      expect(nodes).not.toContain(normalize(ignoredFile));
      expect(nodes).not.toContain(normalize(nestedGitFileA));
      expect(nodes).not.toContain(normalize(nestedGitFileB));
      expect(edges).toContainEqual(
        expect.objectContaining({
          from: normalize(importerFile),
          to: expect.objectContaining({ type: "file", path: normalize(importedFile) }),
          raw: "../../shared-ui/src/money",
        }),
      );
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("graph applies additive --include-glob and --ignore-glob filters to scanned files", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-scan-glob-"));
    const appFile = path.join(tmpDir, "src", "main.ts");
    const specFile = path.join(tmpDir, "src", "main.spec.ts");
    const jsFile = path.join(tmpDir, "src", "legacy.js");
    await fsp.mkdir(path.dirname(appFile), { recursive: true });
    await fsp.writeFile(appFile, "export const main = 1;\n", "utf8");
    await fsp.writeFile(specFile, "export const spec = 1;\n", "utf8");
    await fsp.writeFile(jsFile, "module.exports = 1;\n", "utf8");

    const graph = JSON.parse(
      await runCliCommand([
        "graph",
        "--root",
        tmpDir,
        "--json",
        "--include-glob",
        "src/**/*.ts",
        "--ignore-glob",
        "src/**/*.spec.ts",
      ]),
    ) as { files: string[] };
    const nodes = graph.files.map(normalize);

    expect(nodes).toContain(normalize(appFile));
    expect(nodes).not.toContain(normalize(specFile));
    expect(nodes).not.toContain(normalize(jsFile));
  });
  it("graph rejects duplicates-only root-glob filters", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-root-glob-"));
    const appFile = path.join(tmpDir, "src", "main.ts");
    await fsp.mkdir(path.dirname(appFile), { recursive: true });
    await fsp.writeFile(appFile, "export const main = 1;\n", "utf8");

    await expect(
      runCliInProcess(["graph", "--root", tmpDir, "--json", "--ignore-root-glob", "src/**"], tmpDir),
    ).rejects.toThrow(
      "The --include-root-glob and --ignore-root-glob flags are currently supported only by duplicates.",
    );
  });
  it("graph-delta rejects scan globs combined with git-head alone", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-graph-delta-git-head-"));
    const appFile = path.join(tmpDir, "src", "main.ts");
    await fsp.mkdir(path.dirname(appFile), { recursive: true });
    await fsp.writeFile(appFile, "export const main = 1;\n", "utf8");

    await expect(
      runCliInProcess(["graph-delta", "--root", tmpDir, "--git-head", "HEAD", "--include-glob", "src/**"], tmpDir),
    ).rejects.toThrow(
      "graph-delta does not support CLI discovery globs together with --git-base/--git-head or --changed-since.",
    );
  });

  it("graph-delta prints a concise pretty summary by default", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-graph-delta-pretty-"));
    const appFile = path.join(tmpDir, "src", "main.ts");
    const depFile = path.join(tmpDir, "src", "dep.ts");
    await fsp.mkdir(path.dirname(appFile), { recursive: true });
    await fsp.writeFile(appFile, "import './dep';\nexport const main = 1;\n", "utf8");
    await fsp.writeFile(depFile, "export const dep = 1;\n", "utf8");
    git(tmpDir, ["init"]);
    git(tmpDir, ["add", "."]);
    git(tmpDir, ["commit", "-m", "base"]);
    await fsp.writeFile(appFile, "export const main = 1;\n", "utf8");

    const stdout = await runCliCommand([
      "graph-delta",
      "--root",
      tmpDir,
      "--git-base",
      "HEAD",
      "--git-head",
      "WORKTREE",
    ]);

    expect(stdout).toContain("Graph delta");
    expect(stdout).toContain("Changed files: 1");
    expect(stdout).toContain("Added edges:");
    expect(stdout).toContain("Removed edges:");
    expect(stdout).toContain("Files:");
    expect(stdout).not.toContain("\n\n\n");
  });

  it.each(["--git-base", "--changed-since"])(
    "graph-delta reports deleted and empty Git selections for %s",
    async (flag) => {
      const root = await mkTmpDir("dg-cli-graph-delta-git-selection-");
      try {
        const deleted = path.join(root, "old.ts");
        await fsp.writeFile(deleted, "import './util';\n");
        await fsp.writeFile(path.join(root, "util.ts"), "export const util = 1;\n");
        git(root, ["init", "-q"]);
        git(root, ["add", "-A"]);
        git(root, ["commit", "-qm", "seed"]);
        const command = ["graph-delta", "--root", root, "--cache", "disk", "--no-progress", "--json"];
        await runCliInProcess(command, root);
        await fsp.unlink(deleted);
        git(root, ["add", "-u"]);
        git(root, ["commit", "-qm", "delete old"]);
        clearMemoryCache();

        const { stdout, stderr } = await runCliInProcess([...command, flag, "HEAD~1"], root);
        expect(stderr).toContain("Skipping 1 deleted file(s) from git diff: old.ts");
        expect(stderr).toContain("No changed files detected via git diff.");
        expect(JSON.parse(stdout)).toStrictEqual({
          changedFiles: ["old.ts"],
          added: [],
          removed: [{ from: "old.ts", to: { type: "file", path: "util.ts" }, raw: "./util" }],
        });
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("graph-delta reloads a filtered ignore change and patches the unfiltered reveal", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-graph-delta-reload-"));
    try {
      await fsp.mkdir(path.join(tmpDir, "dynamic"), { recursive: true });
      await fsp.writeFile(path.join(tmpDir, "main.cpp"), "import shapes;\nint probe() { return area(); }\n", "utf8");
      await fsp.writeFile(
        path.join(tmpDir, "dynamic", "shapes.cppm"),
        "export module shapes;\nexport int area() { return 1; }\n",
        "utf8",
      );
      git(tmpDir, ["init"]);
      git(tmpDir, ["add", "."]);
      git(tmpDir, ["commit", "-m", "base"]);
      const graphDelta = async (...flags: string[]): Promise<string> => {
        clearMemoryCache();
        return await runCliCommand(["graph-delta", "--root", tmpDir, "--cache", "disk", ...flags]);
      };
      await graphDelta();

      // The selection omits the untouched importer, which now resolves to an external dependency.
      await fsp.writeFile(path.join(tmpDir, ".gitignore"), "dynamic/shapes.cppm\n", "utf8");
      const pretty = await graphDelta("--include-glob", "dynamic/**");
      expect(pretty).toContain("Graph delta");
      expect(pretty).toContain("Changed files: 0");
      expect(pretty).toContain("Full graph reload required");
      expect(pretty).not.toContain("Added edges:");
      expect(pretty).not.toContain("Removed edges:");

      await fsp.rm(path.join(tmpDir, ".gitignore"));
      expect(JSON.parse(await graphDelta("--json"))).toStrictEqual({
        changedFiles: ["dynamic/shapes.cppm", "main.cpp"],
        added: [{ from: "main.cpp", to: { type: "file", path: "dynamic/shapes.cppm" }, raw: "shapes" }],
        removed: [{ from: "main.cpp", to: { type: "external", name: "shapes" }, raw: "shapes" }],
      });

      // Nothing moved: a delta that can be applied omits the field.
      expect(JSON.parse(await graphDelta("--json"))).toStrictEqual({
        changedFiles: [],
        added: [],
        removed: [],
      });
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it.each([
    { selection: "unfiltered", flags: [] },
    { selection: "CLI glob", flags: ["--include-glob", "src/**"] },
    { selection: "Git range", flags: ["--git-base", "HEAD", "--git-head", "WORKTREE"] },
  ])("graph-delta excludes configured ignores from $selection files and edges", async ({ flags }) => {
    const generated = "src/generated/synth.ts";
    const main = "src/main.ts";
    const root = await createTempProjectRoot("dg-cli-delta-config-ignore-", [
      { path: "codegraph.config.json", contents: '{"discovery":{"ignoreGlobs":["src/generated/**"]}}\n' },
      { path: generated, contents: "import 'ignored-before';\n" },
      { path: main, contents: "import 'before';\n" },
    ]);
    const command = ["graph-delta", "--root", root, "--cache", "disk", "--no-progress", "--json"];
    const edge = (raw: string) => ({ from: main, to: { type: "external", name: raw }, raw });
    try {
      git(root, ["init", "-q"]);
      git(root, ["add", "-A"]);
      git(root, ["commit", "-qm", "seed"]);
      const initial = await runCliInProcess(command, root);
      expect(JSON.parse(initial.stdout)).toStrictEqual({ changedFiles: [main], added: [edge("before")], removed: [] });

      await fsp.writeFile(path.join(root, generated), "import 'ignored-after';\n");
      await fsp.writeFile(path.join(root, main), "import 'after';\n");
      clearMemoryCache();
      const { stdout } = await runCliInProcess([...command, ...flags], root);
      expect(JSON.parse(stdout)).toStrictEqual({
        changedFiles: [main],
        added: [edge("after")],
        removed: [edge("before")],
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("graph rejects scan globs combined with git-head alone when sqlite output is requested", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-graph-git-head-"));
    const appFile = path.join(tmpDir, "src", "main.ts");
    await fsp.mkdir(path.dirname(appFile), { recursive: true });
    await fsp.writeFile(appFile, "export const main = 1;\n", "utf8");

    await expect(
      runCliInProcess(
        ["graph", "--root", tmpDir, "--db", "graph.sqlite", "--git-head", "HEAD", "--include-glob", "src/**"],
        tmpDir,
      ),
    ).rejects.toThrow(
      "graph does not support CLI discovery globs together with --git-base/--git-head or --changed-since when --sqlite/--db is used.",
    );
  });

  it("graph applies codegraph.config.json discovery ignores", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-config-ignore-"));
    const appFile = path.join(tmpDir, "src", "main.ts");
    const sampleFile = path.join(tmpDir, "tests", "samples", "fixture.ts");
    await fsp.mkdir(path.dirname(appFile), { recursive: true });
    await fsp.mkdir(path.dirname(sampleFile), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "codegraph.config.json"),
      JSON.stringify({ discovery: { ignoreGlobs: ["tests/samples/**"] } }),
      "utf8",
    );
    await fsp.writeFile(appFile, "export const main = 1;\n", "utf8");
    await fsp.writeFile(sampleFile, "export const fixture = 1;\n", "utf8");

    const graph = JSON.parse(await runCliCommand(["graph", "--root", tmpDir, "--json"])) as { files: string[] };
    const nodes = graph.files.map(normalize);

    expect(nodes).toContain(normalize(appFile));
    expect(nodes).not.toContain(normalize(sampleFile));
  });

  it("graph query commands apply codegraph.config.json discovery ignores", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-query-config-ignore-"));
    const mainFile = path.join(tmpDir, "src", "main.ts");
    const generatedFile = path.join(tmpDir, "src", "generated.ts");
    await fsp.mkdir(path.dirname(mainFile), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "codegraph.config.json"),
      JSON.stringify({ discovery: { ignoreGlobs: ["src/generated.ts"] } }),
      "utf8",
    );
    await fsp.writeFile(mainFile, "export const main = 1;\n", "utf8");
    await fsp.writeFile(
      generatedFile,
      "import missing from 'missing-pkg';\nexport const generated = missing;\n",
      "utf8",
    );

    const unresolved = JSON.parse(await runCliCommand(["unresolved", "--root", tmpDir, "--json"])) as Array<{
      name: string;
    }>;

    expect(unresolved).toEqual([]);
  });

  it("graph applies codegraph.config.json discovery ignores relative to --root for scoped include roots", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-config-scoped-ignore-"));
    const testsDir = path.join(tmpDir, "tests");
    const appFile = path.join(testsDir, "kept.test.ts");
    const sampleFile = path.join(testsDir, "samples", "fixture.ts");
    await fsp.mkdir(path.dirname(appFile), { recursive: true });
    await fsp.mkdir(path.dirname(sampleFile), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "codegraph.config.json"),
      JSON.stringify({ discovery: { ignoreGlobs: ["tests/samples/**"] } }),
      "utf8",
    );
    await fsp.writeFile(appFile, "export const kept = 1;\n", "utf8");
    await fsp.writeFile(sampleFile, "export const fixture = 1;\n", "utf8");

    const graph = JSON.parse(await runCliCommand(["graph", "--root", tmpDir, testsDir, "--json"])) as {
      files: string[];
    };
    const nodes = graph.files.map(normalize);

    expect(nodes).toContain(normalize(appFile));
    expect(nodes).not.toContain(normalize(sampleFile));
  });

  it("keeps CLI include globs relative to scoped include roots while config ignores stay root-relative", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-scoped-include-glob-"));
    const testsDir = path.join(tmpDir, "tests");
    const unitFile = path.join(testsDir, "unit", "kept.test.ts");
    const generatedUnitFile = path.join(testsDir, "unit", "generated", "drop.test.ts");
    const integrationFile = path.join(testsDir, "integration", "skipped.test.ts");
    const sampleFile = path.join(testsDir, "samples", "fixture.ts");
    await fsp.mkdir(path.dirname(unitFile), { recursive: true });
    await fsp.mkdir(path.dirname(generatedUnitFile), { recursive: true });
    await fsp.mkdir(path.dirname(integrationFile), { recursive: true });
    await fsp.mkdir(path.dirname(sampleFile), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "codegraph.config.json"),
      JSON.stringify({ discovery: { ignoreGlobs: ["tests/samples/**"] } }),
      "utf8",
    );
    await fsp.writeFile(unitFile, "export const kept = 1;\n", "utf8");
    await fsp.writeFile(generatedUnitFile, "export const generated = 1;\n", "utf8");
    await fsp.writeFile(integrationFile, "export const skipped = 1;\n", "utf8");
    await fsp.writeFile(sampleFile, "export const fixture = 1;\n", "utf8");

    const graph = JSON.parse(
      await runCliCommand([
        "graph",
        "--root",
        tmpDir,
        testsDir,
        "--json",
        "--include-glob",
        "unit/**",
        "--ignore-glob",
        "unit/generated/**",
      ]),
    ) as { files: string[] };
    const nodes = graph.files.map(normalize);

    expect(nodes).toContain(normalize(unitFile));
    expect(nodes).not.toContain(normalize(generatedUnitFile));
    expect(nodes).not.toContain(normalize(integrationFile));
    expect(nodes).not.toContain(normalize(sampleFile));
  });

  it("--resolve-node-modules does not make node_modules a direct scan root", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-node-modules-scan-"));
    const packageFile = path.join(tmpDir, "node_modules", "my-pkg", "index.js");
    await fsp.mkdir(path.dirname(packageFile), { recursive: true });
    await fsp.writeFile(packageFile, "module.exports = 1;\n", "utf8");
    await fsp.writeFile(path.join(tmpDir, "main.js"), "export const main = 1;\n", "utf8");

    const graph = JSON.parse(await runCliCommand(["graph", "--root", tmpDir, "--json", "--resolve-node-modules"])) as {
      files: string[];
    };

    expect(graph.files.map(normalize)).not.toContain(normalize(packageFile));
  });

  it("graph --report writes native backend counters to the report file", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-report-"));
    const reportPath = path.join(tmpDir, "graph-report.json");
    const result = await runCliCommandDetailed([
      "graph",
      "--json",
      "--stdout",
      "--report",
      "--report-file",
      reportPath,
      "--cache",
      "off",
      tsRoot,
    ]);

    const graph = JSON.parse(result.stdout) as { files: string[]; fileEdges: unknown[] };
    expect(graph.files.length).toBeGreaterThan(0);

    const rawReport = await fsp.readFile(reportPath, "utf8");
    const report = JSON.parse(rawReport) as {
      command: string;
      index?: {
        backend?: {
          native?: {
            byLanguage: Record<string, { filesSeen: number }>;
          };
        };
      };
    };

    expect(report.command).toBe("graph");
    expect(report.index?.backend?.native?.byLanguage.ts?.filesSeen).toBeGreaterThan(0);
    expect(result.stderr).not.toContain("Backend:");
    expect(result.stderr).not.toContain("Unsupported file extension");
  });

  it("rejects out-of-root file navigation inputs explicitly", async () => {
    const outsideFile = path.resolve(process.cwd(), "README.md");

    const dumpmodResult = await runCliWithExit(["dumpmod", "--json", outsideFile, "--root", tsRoot], process.cwd());
    expect(dumpmodResult.exitCode).toBe(1);
    const dumpmod = JSON.parse(dumpmodResult.stdout) as {
      status: string;
      reason?: string;
      error?: string;
    };
    expect(dumpmod.status).toBe("error");
    expect(dumpmod.reason).toBe("outside_project_root");
    expect(dumpmod.error).toContain("outside project root");

    const gotoResult = await runCliWithExit(["goto", "--json", outsideFile, "1", "1", "--root", tsRoot], process.cwd());
    expect(gotoResult.exitCode).toBe(1);
    const goto = JSON.parse(gotoResult.stdout) as {
      status: string;
      reason?: string;
      error?: string;
    };
    expect(goto.status).toBe("error");
    expect(goto.reason).toBe("outside_project_root");

    const refsResult = await runCliWithExit(
      ["refs", "--json", "--file", outsideFile, "--line", "1", "--col", "1", "--root", tsRoot],
      process.cwd(),
    );
    expect(refsResult.exitCode).toBe(1);
    const refs = JSON.parse(refsResult.stdout) as {
      status: string;
      reason?: string;
      error?: string;
    };
    expect(refs.status).toBe("error");
    expect(refs.reason).toBe("outside_project_root");

    const depsResult = await runCliWithExit(["deps", outsideFile, "--root", tsRoot, "--json"], process.cwd());
    expect(depsResult.exitCode).toBe(1);
    const deps = JSON.parse(depsResult.stdout) as {
      status: string;
      reason?: string;
      error?: string;
    };
    expect(deps.status).toBe("error");
    expect(deps.reason).toBe("outside_project_root");

    const pathResultCapture = await runCliWithExit(
      ["path", outsideFile, "main.ts", "--root", tsRoot, "--json"],
      process.cwd(),
    );
    expect(pathResultCapture.exitCode).toBe(1);

    const pathResult = JSON.parse(pathResultCapture.stdout) as {
      status: string;
      reason?: string;
      error?: string;
    };
    expect(pathResult.status).toBe("error");
    expect(pathResult.reason).toBe("outside_project_root");
  });
  it("uses exit 2 for parse failures and exit 1 for valid unmatched targets", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-cli-exit-codes-"));
    await fsp.writeFile(path.join(root, "main.ts"), "export const value = 1;\n", "utf8");

    try {
      const malformedOption = await runCliWithExit(
        ["supertypes", "value", "--depth", "not-a-number", "--root", root, "--json"],
        root,
      );
      const badPath = await runCliWithExit(["deps", "missing.ts", "--root", root, "--json"], root);
      const unresolvedSymbol = await runCliWithExit(["goto", "main.ts::missing", "--root", root, "--json"], root);
      const missingExplainTarget = await runCliWithExit(["explain", "missing.ts", "--root", root, "--json"], root);

      expect(malformedOption.exitCode).toBe(2);
      expect(badPath.exitCode).toBe(1);
      expect(unresolvedSymbol.exitCode).toBe(1);
      expect(missingExplainTarget.exitCode).toBe(1);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("exits non-zero for missing deps files instead of empty arrays", async () => {
    const missing = path.join(tsRoot, "definitely-missing-file.ts");
    const result = await runCliWithExit(["deps", missing, "--root", tsRoot, "--json"], process.cwd());
    expect(result.exitCode).toBe(1);
    const payload = JSON.parse(result.stdout) as { status: string; reason?: string };
    expect(payload.status).toBe("not_found");
    expect(payload.reason).toBe("file_not_indexed");
  });

  it("sql runs raw queries against the SQLite graph export", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-sql-"));
    await fsp.writeFile(path.join(tmpDir, "main.ts"), "export function helper() { return 1; }\n", "utf8");
    const dbPath = path.join(tmpDir, "graph.sqlite");
    await runCliCommand(["graph", "--root", tmpDir, "--sqlite", dbPath]);
    const pretty = await runCliCommand([
      "sql",
      "--db",
      dbPath,
      "--query",
      "SELECT name FROM symbols WHERE kind = 'function';",
    ]);
    const stdout = await runCliCommand([
      "sql",
      "--json",
      "--db",
      dbPath,
      "--query",
      "SELECT name FROM symbols WHERE kind = 'function';",
    ]);
    const result = JSON.parse(stdout) as {
      columns: string[];
      rows: Array<Array<unknown>>;
    };
    expect(pretty).toContain('name\n"helper"');
    expect(result.columns).toEqual(["name"]);
    const names = result.rows.map((row) => String(row[0]));
    expect(names).toContain("helper");
  });

  it("sql does not parse project config from the current working directory", async () => {
    const projectDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-sql-db-"));
    const cwdDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-sql-bad-config-"));
    await fsp.writeFile(path.join(projectDir, "main.ts"), "export function helper() { return 1; }\n", "utf8");
    await fsp.writeFile(path.join(cwdDir, "codegraph.config.json"), "{ not valid json", "utf8");
    const dbPath = path.join(projectDir, "graph.sqlite");
    await runCliCommand(["graph", "--root", projectDir, "--sqlite", dbPath]);

    const stdout = await runCliCommandDetailed(
      ["sql", "--json", "--db", dbPath, "--query", "SELECT COUNT(*) AS count FROM symbols;"],
      undefined,
      cwdDir,
    );
    const result = JSON.parse(stdout.stdout) as {
      columns: string[];
      rows: Array<Array<unknown>>;
    };

    expect(result.columns).toEqual(["count"]);
    expect(result.rows).toEqual([[1]]);
  });

  it("sql rejects mutating statements and leaves the graph export intact", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-sql-readonly-"));
    await fsp.writeFile(path.join(tmpDir, "main.ts"), "export function helper() { return 1; }\n", "utf8");
    const dbPath = path.join(tmpDir, "graph.sqlite");
    await runCliCommand(["graph", "--root", tmpDir, "--sqlite", dbPath]);

    await expect(
      runCliCommandDetailed(["sql", "--json", "--db", dbPath, "--query", "DELETE FROM symbols RETURNING name;"]),
    ).rejects.toThrow(/read-only result-producing statements/);

    const stdout = await runCliCommand([
      "sql",
      "--json",
      "--db",
      dbPath,
      "--query",
      "SELECT COUNT(*) AS count FROM symbols;",
    ]);
    const result = JSON.parse(stdout) as {
      columns: string[];
      rows: Array<Array<unknown>>;
    };
    expect(result.columns).toEqual(["count"]);
    expect(result.rows).toEqual([[1]]);
  });

  it("skill print-path returns the bundled raw skill directory", async () => {
    const stdout = await runCliCommand(["skill", "--json", "print-path"]);
    const skillPath = JSON.parse(stdout) as string;
    expect(normalize(skillPath)).toMatch(/codegraph-skill\/codegraph$/);
  });

  it("skill doctor reports the requested target and current install status", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-skill-doctor-"));
    const targetDir = skillInstallTarget(tmpDir);
    const stdout = await runCliCommand(["skill", "--json", "doctor", "--target", targetDir]);
    const report = JSON.parse(stdout) as {
      bundledSkillDir: string | null;
      bundledArchivePath?: string | null;
      installTargetDir: string;
      installedSkill: {
        targetDirExists: boolean;
        skillFilePresent: boolean;
        skillFilePath: string;
      };
    };

    expect(report.bundledSkillDir).toContain("codegraph-skill/codegraph");
    expect(report.bundledArchivePath).toBeUndefined();
    expect(normalize(report.installTargetDir)).toBe(normalize(targetDir));
    expect(report.installedSkill.targetDirExists).toBe(false);
    expect(report.installedSkill.skillFilePresent).toBe(false);
    expect(normalize(report.installedSkill.skillFilePath)).toBe(normalize(path.join(targetDir, "SKILL.md")));
  });

  it("doctor reports package identity and backend state when no artifact path is provided", async () => {
    const stdout = await runCliCommand(["doctor", "--json"]);
    const report = JSON.parse(stdout) as {
      package: { name: string; version: string; packageRoot: string };
      native: { available: boolean; supportedLanguageIds: string[] };
      indexArtifact?: unknown;
    };

    expect(report.package.name).toBe(packageJson.name);
    expect(report.package.version).toBe(packageJson.version);
    expect(normalize(report.package.packageRoot)).toBe(normalize(process.cwd()));
    expect(typeof report.native.available).toBe("boolean");
    expect(Array.isArray(report.native.supportedLanguageIds)).toBe(true);
    expect(report.indexArtifact).toBeUndefined();
  });

  it("doctor classifies cache artifacts before generic JSON and SQLite files", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-doctor-"));
    const cases = [
      { name: "consolidated manifest", relativePath: ".codegraph/cache/index-v1/manifest.json", type: "diskCache" },
      {
        name: "consolidated SQLite",
        relativePath: ".codegraph/cache/index-v1/index-cache.sqlite",
        type: "diskCache",
      },
      { name: "legacy manifest", relativePath: ".codegraph-cache/index-v1/manifest.json", type: "diskCache" },
      { name: "legacy SQLite", relativePath: ".codegraph-cache/index-v1/index-cache.sqlite", type: "diskCache" },
      { name: "ordinary JSON", relativePath: "codegraph.json", type: "jsonGraph" },
      { name: "ordinary SQLite", relativePath: "graph.sqlite", type: "sqliteGraph" },
    ] as const;

    for (const testCase of cases) {
      const artifactPath = path.join(tmpDir, testCase.relativePath);
      await fsp.mkdir(path.dirname(artifactPath), { recursive: true });
      await fsp.writeFile(artifactPath, "{}\n", "utf8");

      const result = await runCliCommandDetailed(["doctor", "--json", artifactPath], undefined, tmpDir);
      const report = JSON.parse(result.stdout) as {
        indexArtifact: { type: string; exists: boolean; path: string };
      };

      expect(report.indexArtifact.type).toBe(testCase.type);
      expect(report.indexArtifact.exists).toBe(true);
      expect(normalize(report.indexArtifact.path)).toBe(normalize(artifactPath));
    }
  });

  it("hotspots honors --limit and include roots without reusing the project index", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-hotspots-"));
    const srcDir = path.join(tmpDir, "src");
    const testDir = path.join(tmpDir, "tests");
    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.mkdir(testDir, { recursive: true });
    await fsp.writeFile(path.join(srcDir, "a.ts"), "import { b } from './b';\nexport const a = b;\n", "utf8");
    await fsp.writeFile(path.join(srcDir, "b.ts"), "export const b = 1;\n", "utf8");
    await fsp.writeFile(
      path.join(testDir, "spec.ts"),
      "import { a } from '../src/a';\nexport const spec = a;\n",
      "utf8",
    );

    const coldResult = await runCliCommandDetailed([
      "hotspots",
      "--root",
      tmpDir,
      srcDir,
      "--limit",
      "1",
      "--json",
      "--cache",
      "off",
    ]);
    const coldHotspots = JSON.parse(coldResult.stdout) as Array<{
      file: string;
      fanIn: number;
      fanOut: number;
      score: number;
    }>;
    expect(coldHotspots).toEqual([
      {
        file: normalize(path.join(srcDir, "b.ts")),
        fanIn: 1,
        fanOut: 0,
        score: 2,
      },
    ]);
    expect(coldResult.stderr).not.toContain("Index cache: manifest=");

    await runCliCommand(["index", "--json", "--root", tmpDir]);
    const result = await runCliCommandDetailed(["hotspots", "--root", tmpDir, srcDir, "--limit", "1", "--json"]);

    const hotspots = JSON.parse(result.stdout) as Array<{
      file: string;
      fanIn: number;
      fanOut: number;
      score: number;
    }>;
    expect(hotspots).toEqual(coldHotspots);
    expect(result.stderr).not.toContain("Index cache: manifest=");
  });

  it("honors --cache-dir for index, goto, hotspots, and inspect instead of silently writing to the default location", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-cache-dir-"));
    await fsp.writeFile(path.join(tmpDir, "main.ts"), "export const main = 1;\n", "utf8");
    await fsp.writeFile(
      path.join(tmpDir, "usage.ts"),
      "import { main } from './main';\nexport const used = main;\n",
      "utf8",
    );
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-cache-dir-target-"));
    const expectedCachePath = cacheRoot(tmpDir, { cache: "disk", cacheDir });

    await runCliCommand(["index", "--json", "--root", tmpDir, "--cache-dir", cacheDir]);
    await expect(fsp.stat(path.join(expectedCachePath, "manifest.json"))).resolves.toBeTruthy();
    await expect(fsp.stat(path.join(cacheFolder(tmpDir), "manifest.json"))).rejects.toThrow();

    await fsp.rm(expectedCachePath, { recursive: true, force: true });
    const gotoStdout = await runCliCommand([
      "goto",
      `${path.join(tmpDir, "usage.ts")}:1:10`,
      "--root",
      tmpDir,
      "--cache-dir",
      cacheDir,
      "--json",
    ]);
    expect(JSON.parse(gotoStdout)).toMatchObject({ status: "ok" });
    await expect(fsp.stat(path.join(expectedCachePath, "manifest.json"))).resolves.toBeTruthy();

    await fsp.rm(expectedCachePath, { recursive: true, force: true });
    const hotspotsStdout = await runCliCommand(["hotspots", "--root", tmpDir, "--cache-dir", cacheDir, "--json"]);
    expect(JSON.parse(hotspotsStdout)).toBeInstanceOf(Array);
    await expect(fsp.stat(path.join(expectedCachePath, "manifest.json"))).resolves.toBeTruthy();

    const inspectStdout = await runCliCommand(["inspect", "--root", tmpDir, "--cache-dir", cacheDir, "--json"]);
    const inspectReport = JSON.parse(inspectStdout) as { indexCache?: { manifestPath?: string } };
    expect(normalize(inspectReport.indexCache?.manifestPath ?? "")).toContain(normalize(cacheDir));
  });

  it("inspect emits backend, file summary, scoped hotspots, and recommended commands", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-inspect-"));
    const srcDir = path.join(tmpDir, "src");
    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ dependencies: { react: "^19.0.0" } }),
      "utf8",
    );
    await fsp.writeFile(
      path.join(srcDir, "a.ts"),
      "import { b } from './b';\nimport React from 'react';\nexport const a = b;\nexport { React };\n",
      "utf8",
    );
    await fsp.writeFile(path.join(srcDir, "b.ts"), "export const b = 1;\n", "utf8");
    const duplicateSource = `
export function summarizeInvoices(rows: Array<{ amount: number; tax: number }>) {
  const output: string[] = [];
  for (const row of rows) {
    const subtotal = row.amount + row.tax;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    output.push(label + ":" + rounded.toFixed(2));
  }
  return output.filter((value) => value.includes(":")).join(",");
}
`;
    await fsp.writeFile(path.join(srcDir, "c.ts"), duplicateSource, "utf8");
    await fsp.writeFile(path.join(srcDir, "d.ts"), duplicateSource, "utf8");

    const stdout = await runCliCommand(["inspect", "--json", "--root", tmpDir, srcDir, "--limit", "1"]);
    const report = JSON.parse(stdout) as {
      root: string;
      includeRoots: string[];
      backend: {
        native: {
          available: boolean;
          supportedLanguageIds: string[];
        };
      };
      files: {
        total: number;
        byLanguage: Record<string, number>;
      };
      hotspots: Array<{ file: string; fanIn: number; fanOut: number; score: number }>;
      unresolved: { total: number; top: Array<{ name: string; importerCount: number }> };
      cycles: { total: number; top: Array<{ files: string[]; priorityScore: number; size: number }> };
      duplicates: { enabled: false };
      recommendedCommands: string[];
    };

    expect(report.root).toBe(normalize(tmpDir));
    expect(report.includeRoots).toEqual([normalize(srcDir)]);
    expect(typeof report.backend.native.available).toBe("boolean");
    expect(Array.isArray(report.backend.native.supportedLanguageIds)).toBe(true);
    expect(report.files.total).toBe(4);
    expect(report.files.byLanguage.ts).toBe(4);
    expect(report.hotspots.length).toBe(1);
    expect(report.hotspots[0].file).toBe(normalize(path.join(srcDir, "b.ts")));
    expect(report.unresolved.total).toBe(0);
    expect(report.unresolved.top).toEqual([]);
    expect(report.cycles.total).toBe(0);
    expect(report.cycles.top).toEqual([]);
    expect(report.duplicates).toEqual({ enabled: false });

    const duplicatesStdout = await runCliCommand([
      "inspect",
      "--json",
      "--duplicates",
      "--root",
      tmpDir,
      srcDir,
      "--limit",
      "1",
    ]);
    const duplicatesReport = JSON.parse(duplicatesStdout) as {
      duplicates: {
        enabled: true;
        total: number;
        omitted: number;
        minConfidence: string;
        top: Array<{
          confidence: string;
          cloneType: string;
          left: { file: string; startLine: number; endLine: number; tokenCount: number; name?: string };
          right: { file: string; startLine: number; endLine: number; tokenCount: number; name?: string };
          rawPairCount: number;
        }>;
      };
    };
    expect(duplicatesReport.duplicates.enabled).toBe(true);
    expect(duplicatesReport.duplicates.total).toBeGreaterThan(0);
    expect(duplicatesReport.duplicates.omitted).toBeGreaterThanOrEqual(0);
    expect(duplicatesReport.duplicates.minConfidence).toBe("high");
    expect(duplicatesReport.duplicates.top).toHaveLength(1);
    expect(duplicatesReport.duplicates.top[0]?.confidence).toBe("high");
    expect(duplicatesReport.duplicates.top[0]?.cloneType).toBe("exact");
    expect(duplicatesReport.duplicates.top[0]?.left.file).toBe("src/c.ts");
    expect(duplicatesReport.duplicates.top[0]?.right.file).toBe("src/d.ts");
    expect(duplicatesReport.duplicates.top[0]?.left.tokenCount).toBeGreaterThan(40);
    expect(duplicatesReport.duplicates.top[0]?.rawPairCount).toBeGreaterThan(0);
    expect(report.recommendedCommands).toContain(
      `codegraph hotspots --root "${normalize(tmpDir)}" "${normalize(srcDir)}" --limit 20 --json`,
    );
    expect(report.recommendedCommands).toContain(
      `codegraph graph --root "${normalize(tmpDir)}" "${normalize(srcDir)}" --json --symbols-detailed`,
    );
    expect(report.recommendedCommands).toContain(
      `codegraph duplicates --root "${normalize(tmpDir)}" "${normalize(srcDir)}" --json --min-confidence medium --limit 20 --include-same-file`,
    );
    expect(report.recommendedCommands).toContain(`codegraph doctor "${normalize(cacheFolder(tmpDir))}"`);
  });

  it("inspect supports relative --root include roots with project-root config ignores", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-inspect-relative-root-"));
    const srcDir = path.join(tmpDir, "src");
    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "codegraph.config.json"),
      JSON.stringify({ discovery: { ignoreGlobs: ["src/ignored.ts"] } }),
      "utf8",
    );
    await fsp.writeFile(
      path.join(srcDir, "a.ts"),
      "import { b } from './b';\nimport { missing } from './missing';\nexport const a = b + missing;\n",
      "utf8",
    );
    await fsp.writeFile(path.join(srcDir, "b.ts"), "import { a } from './a';\nexport const b = a;\n", "utf8");
    await fsp.writeFile(path.join(srcDir, "ignored.ts"), "export const ignored = 1;\n", "utf8");

    const { stdout } = await runCliCommandDetailed(
      ["inspect", "--json", "--root", ".", "./src", "--limit", "5"],
      undefined,
      tmpDir,
    );
    const report = JSON.parse(stdout) as {
      root: string;
      includeRoots: string[];
      files: {
        total: number;
        byLanguage: Record<string, number>;
      };
      unresolved: { total: number };
      cycles: { total: number };
      recommendedCommands: string[];
    };

    expect(report.root).toBe(normalize(tmpDir));
    expect(report.includeRoots).toEqual([normalize(srcDir)]);
    expect(report.files.total).toBe(2);
    expect(report.files.byLanguage.ts).toBe(2);
    expect(report.unresolved.total).toBe(1);
    expect(report.cycles.total).toBe(1);
    expect(report.recommendedCommands).toContain(
      `codegraph unresolved --root "${normalize(tmpDir)}" "${normalize(srcDir)}" --json`,
    );
    expect(report.recommendedCommands).toContain(
      `codegraph cycles --root "${normalize(tmpDir)}" "${normalize(srcDir)}" --sort priority --json`,
    );
  });

  it("inspect keeps scoped summaries with cold builds and warm disk cache", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-inspect-cache-scope-"));
    const srcDir = path.join(tmpDir, "src");
    const testDir = path.join(tmpDir, "tests");
    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.mkdir(testDir, { recursive: true });
    await fsp.writeFile(
      path.join(srcDir, "a.ts"),
      "import { b } from './b';\nimport { missing } from './missing';\nexport const a = b + missing;\n",
      "utf8",
    );
    await fsp.writeFile(path.join(srcDir, "b.ts"), "import { a } from './a';\nexport const b = a;\n", "utf8");
    await fsp.writeFile(
      path.join(testDir, "spec.ts"),
      "import { a } from '../src/a';\nexport const spec = a;\n",
      "utf8",
    );

    const readReport = (stdout: string) =>
      JSON.parse(stdout) as {
        files: { total: number; byLanguage: Record<string, number> };
        hotspots: Array<{ file: string; fanIn: number; fanOut: number; score: number }>;
        unresolved: { total: number; top: Array<{ name: string; importerCount: number }> };
        cycles: { total: number; top: Array<{ files: string[]; size: number }> };
        indexCache?: { manifestPath: string };
      };
    const expectScopedReport = (report: ReturnType<typeof readReport>) => {
      expect(report.files.total).toBe(2);
      expect(report.files.byLanguage.ts).toBe(2);
      expect(report.hotspots).toEqual([
        {
          file: normalize(path.join(srcDir, "a.ts")),
          fanIn: 1,
          fanOut: 2,
          score: 4,
        },
        {
          file: normalize(path.join(srcDir, "b.ts")),
          fanIn: 1,
          fanOut: 1,
          score: 3,
        },
      ]);
      expect(report.unresolved).toEqual({ total: 1, top: [{ name: "./missing", importerCount: 1 }] });
      expect(report.cycles.total).toBe(1);
      expect(report.cycles.top[0]?.files.sort()).toEqual(
        [path.join(srcDir, "a.ts"), path.join(srcDir, "b.ts")].map(normalize).sort(),
      );
      expect(report.cycles.top[0]?.size).toBe(2);
    };

    const coldResult = await runCliCommandDetailed(["inspect", "--json", "--root", tmpDir, srcDir, "--limit", "5"]);
    const coldReport = readReport(coldResult.stdout);
    expectScopedReport(coldReport);
    expect(coldReport.indexCache).toBeUndefined();
    expect(coldResult.stderr).not.toContain("Index cache: manifest=");

    await runCliCommand(["index", "--json", "--root", tmpDir]);
    const warmResult = await runCliCommandDetailed(["inspect", "--json", "--root", tmpDir, srcDir, "--limit", "5"]);
    const warmReport = readReport(warmResult.stdout);
    expectScopedReport(warmReport);
    expect(warmReport.indexCache).toBeUndefined();
    expect(warmResult.stderr).not.toContain("Index cache: manifest=");
  });

  it("unresolved filters declared dependencies for scoped roots", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-unresolved-scoped-"));
    try {
      const srcDir = path.join(tmpDir, "src");
      await fsp.mkdir(srcDir, { recursive: true });
      await fsp.writeFile(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ dependencies: { react: "^19.0.0" } }),
        "utf8",
      );
      await fsp.writeFile(
        path.join(srcDir, "a.ts"),
        "import React from 'react';\nimport missing from 'missing-package';\nexport { React, missing };\n",
        "utf8",
      );

      const stdout = await runCliCommand(["unresolved", "--root", srcDir, "--json"]);
      const unresolved = JSON.parse(stdout) as Array<{ name: string }>;

      expect(unresolved.map((entry) => entry.name)).toEqual(["missing-package"]);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("hotspots rejects invalid --limit values", async () => {
    await expect(runCliCommand(["hotspots", "--root", tsRoot, "--limit", "0"])).rejects.toThrow(
      /Invalid --limit value "0"/i,
    );
  });

  it("graph rejects invalid integer options", async () => {
    await expect(runCliCommand(["graph", "--json", "--stdout", "--root", tsRoot, "--threads", "1.5"])).rejects.toThrow(
      /Invalid --threads value "1.5"/i,
    );
  });

  it("inspect rejects invalid --cache values", async () => {
    await expect(runCliCommand(["inspect", "--json", "--root", tsRoot, "--cache", "banana"])).rejects.toThrow(
      /Invalid --cache value "banana"/i,
    );
  });

  it("agent commands reject invalid shared index options", async () => {
    await expect(runCliCommand(["search", "hello", "--root", tsRoot, "--cache", "banana"])).rejects.toThrow(
      /Invalid --cache value "banana"/i,
    );
    await expect(runCliCommand(["orient", "--json", "--root", tsRoot, "--threads", "1.5"])).rejects.toThrow(
      /Invalid --threads value "1.5"/i,
    );
    await expect(runCliCommand(["orient", "--json", "--root", tsRoot, "--health", "deep"])).rejects.toThrow(
      /Invalid --health value "deep"/i,
    );
  });

  it("skill install copies the bundled skill into the target directory", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-skill-install-"));
    const targetDir = skillInstallTarget(tmpDir);
    await fsp.mkdir(path.dirname(targetDir), { recursive: true });
    const stdout = await runCliCommand(["skill", "--json", "install", "--target", targetDir]);
    const result = JSON.parse(stdout) as {
      installed: boolean;
      skillFilePath: string;
      targetDir: string;
    };

    expect(result.installed).toBe(true);
    expect(normalize(result.targetDir)).toBe(normalize(targetDir));
    const installedSkill = await fsp.readFile(path.join(targetDir, "SKILL.md"), "utf8");
    expect(installedSkill).toContain("name: codegraph");
    expect(normalize(result.skillFilePath)).toBe(normalize(path.join(targetDir, "SKILL.md")));
  });

  it("skill install creates explicit target parents when the target is safe", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-skill-parent-"));
    const targetDir = skillInstallTarget(tmpDir);

    const stdout = await runCliCommand(["skill", "--json", "install", "--target", targetDir]);
    const payload = JSON.parse(stdout) as {
      installed: boolean;
      skillFilePath: string;
      targetDir: string;
    };

    expect(payload.installed).toBe(true);
    expect(normalize(payload.targetDir)).toBe(normalize(targetDir));
    expect(normalize(payload.skillFilePath)).toBe(normalize(path.join(targetDir, "SKILL.md")));
    const installedSkill = await fsp.readFile(path.join(targetDir, "SKILL.md"), "utf8");
    expect(installedSkill).toContain("name: codegraph");
  });

  it("skill install creates missing agent skills directories for safe defaults", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-skill-agent-"));
    const skillsDir = path.join(tmpDir, ".claude", "skills");
    const targetDir = path.join(skillsDir, "codegraph");
    const env = {
      HOME: tmpDir,
      USERPROFILE: tmpDir,
      CODEX_HOME: "",
    };

    const result = await runCliCommandDetailed(
      ["skill", "--json", "install", "--agent", "claude"],
      undefined,
      process.cwd(),
      env,
    );
    const payload = JSON.parse(result.stdout) as {
      agent: string;
      installed: boolean;
      skillFilePath: string;
      targetDir: string;
    };

    expect(payload.agent).toBe("claude");
    expect(payload.installed).toBe(true);
    expect(normalize(payload.targetDir)).toBe(normalize(targetDir));
    expect(normalize(payload.skillFilePath)).toBe(normalize(path.join(targetDir, "SKILL.md")));
    const installedSkill = await fsp.readFile(path.join(targetDir, "SKILL.md"), "utf8");
    expect(installedSkill).toContain("name: codegraph");
  });

  it("skill install uses the universal agents skills directory when requested", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-skill-agents-"));
    const skillsDir = path.join(tmpDir, ".agents", "skills");
    const targetDir = path.join(skillsDir, "codegraph");
    const env = {
      HOME: tmpDir,
      USERPROFILE: tmpDir,
      CODEX_HOME: "",
    };

    const result = await runCliCommandDetailed(
      ["skill", "--json", "install", "--agent", "agents"],
      undefined,
      process.cwd(),
      env,
    );
    const payload = JSON.parse(result.stdout) as {
      agent: string;
      installed: boolean;
      skillFilePath: string;
      targetDir: string;
    };

    expect(payload.agent).toBe("agents");
    expect(payload.installed).toBe(true);
    expect(normalize(payload.targetDir)).toBe(normalize(targetDir));
    expect(normalize(payload.skillFilePath)).toBe(normalize(path.join(targetDir, "SKILL.md")));
    const installedSkill = await fsp.readFile(path.join(targetDir, "SKILL.md"), "utf8");
    expect(installedSkill).toContain("name: codegraph");
  });

  it("resolves all agent default skill install targets", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-skill-matrix-"));
    const cases: Array<{ agent: SkillInstallAgent; targetDir: string }> = [
      { agent: "agents", targetDir: path.join(tmpDir, ".agents", "skills", "codegraph") },
      { agent: "claude", targetDir: path.join(tmpDir, ".claude", "skills", "codegraph") },
      { agent: "codex", targetDir: path.join(tmpDir, ".codex", "skills", "codegraph") },
      { agent: "cursor", targetDir: path.join(tmpDir, ".cursor", "skills", "codegraph") },
      { agent: "gemini", targetDir: path.join(tmpDir, ".gemini", "skills", "codegraph") },
      { agent: "opencode", targetDir: path.join(tmpDir, ".config", "opencode", "skills", "codegraph") },
      { agent: "omp", targetDir: path.join(tmpDir, ".omp", "agent", "managed-skills", "codegraph") },
      { agent: "kilo", targetDir: path.join(tmpDir, ".kilocode", "skills", "codegraph") },
    ];

    for (const entry of cases) {
      expect(normalize(getSkillTargetDirForAgent(entry.agent, tmpDir, { CODEX_HOME: "" }))).toBe(
        normalize(entry.targetDir),
      );
    }
    expect(normalize(getSkillTargetDirForAgent("codex", tmpDir, { CODEX_HOME: path.join(tmpDir, "codex-home") }))).toBe(
      normalize(path.join(tmpDir, "codex-home", "skills", "codegraph")),
    );
  });

  it("skill install copies the bundled skill into the Cursor skills directory", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-skill-cursor-"));
    const skillsDir = path.join(tmpDir, ".cursor", "skills");
    const targetDir = path.join(skillsDir, "codegraph");

    await fsp.mkdir(skillsDir, { recursive: true });
    const result = await runCliCommandDetailed(
      ["skill", "--json", "install", "--target", targetDir],
      undefined,
      tmpDir,
    );
    const payload = JSON.parse(result.stdout) as {
      installed: boolean;
      skillFilePath: string;
      targetDir: string;
    };

    expect(payload.installed).toBe(true);
    expect(normalize(payload.targetDir)).toBe(normalize(targetDir));
    expect(normalize(payload.skillFilePath)).toBe(normalize(path.join(targetDir, "SKILL.md")));
    const skill = await fsp.readFile(path.join(targetDir, "SKILL.md"), "utf8");
    expect(skill).toContain("name: codegraph");
  });

  it("skill install accepts an explicit OMP managed skill target", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-skill-omp-target-"));
    const targetDir = path.join(tmpDir, ".omp", "agent", "managed-skills", "codegraph");

    const result = await runCliCommandDetailed(
      ["skill", "--json", "install", "--target", targetDir],
      undefined,
      tmpDir,
    );
    const payload = JSON.parse(result.stdout) as {
      installed: boolean;
      skillFilePath: string;
      targetDir: string;
    };

    expect(payload.installed).toBe(true);
    expect(normalize(payload.targetDir)).toBe(normalize(targetDir));
    expect(normalize(payload.skillFilePath)).toBe(normalize(path.join(targetDir, "SKILL.md")));
    await expect(fsp.readFile(path.join(targetDir, "SKILL.md"), "utf8")).resolves.toContain("name: codegraph");
  });

  it.runIf(process.platform === "win32")("accepts case-insensitive Windows skill target segments", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-skill-windows-case-"));
    const targetDir = path.join(tmpDir, ".codex", "Skills", "Codegraph");

    await runCliCommandDetailed(["skill", "--json", "install", "--target", targetDir], undefined, tmpDir);

    await expect(fsp.readFile(path.join(targetDir, "SKILL.md"), "utf8")).resolves.toContain("name: codegraph");
  });

  it("skill doctor reports an agent-specific default target", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-skill-doctor-agent-"));
    const targetDir = path.join(tmpDir, ".config", "opencode", "skills", "codegraph");
    const env = {
      HOME: tmpDir,
      USERPROFILE: tmpDir,
      CODEX_HOME: "",
      XDG_CONFIG_HOME: "",
    };

    await fsp.mkdir(path.dirname(targetDir), { recursive: true });
    const result = await runCliCommandDetailed(
      ["skill", "--json", "doctor", "--agent", "opencode"],
      undefined,
      process.cwd(),
      env,
    );
    const report = JSON.parse(result.stdout) as {
      agent?: string;
      defaultTargetDir: string;
      installTargetDir: string;
      requestedTargetDir?: string;
    };

    expect(report.agent).toBe("opencode");
    expect(normalize(report.defaultTargetDir)).toBe(normalize(targetDir));
    expect(normalize(report.installTargetDir)).toBe(normalize(targetDir));
    expect(report.requestedTargetDir).toBeUndefined();
  });

  it("skill install --force replaces stale files in the target directory", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-skill-force-"));
    const targetDir = skillInstallTarget(tmpDir);
    await fsp.mkdir(targetDir, { recursive: true });
    await fsp.writeFile(path.join(targetDir, "stale.txt"), "old\n", "utf8");

    await runCliCommand(["skill", "--json", "install", "--target", targetDir, "--force"]);

    await expect(fsp.stat(path.join(targetDir, "stale.txt"))).rejects.toThrow();
    const installedSkill = await fsp.readFile(path.join(targetDir, "SKILL.md"), "utf8");
    expect(installedSkill).toContain("name: codegraph");
  });

  it("skill install rejects unsafe target directories", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-skill-unsafe-"));
    await expect(runCliCommand(["skill", "--json", "install", "--target", tmpDir, "--force"])).rejects.toThrow(
      /target directory must end with/i,
    );
  });

  it("grep supports plain-text regex mode via --pattern (and --glob)", async () => {
    const stdout = await runCliCommand([
      "grep",
      "--json",
      "--root",
      tsRoot,
      "--pattern",
      "helperFunction",
      "--glob",
      "utils.ts",
      "--max-hits",
      "50",
    ]);
    const envelope = JSON.parse(stdout) as {
      items: Array<{
        file: string;
        line: number;
        column: number;
        match: string;
      }>;
      truncated: boolean;
    };
    const hits = envelope.items;
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.file === "utils.ts")).toBe(true);
    expect(hits.every((h) => typeof h.line === "number" && typeof h.column === "number")).toBe(true);
    expect(envelope.truncated).toBe(false);
  });

  it("grep rejects invalid --max-hits values", async () => {
    await expect(
      runCliCommand(["grep", "--json", "--root", tsRoot, "--pattern", "helperFunction", "--max-hits", "0"]),
    ).rejects.toThrow(/Invalid --max-hits value "0"/i);
  });

  it("grep --max-hits exits 2 above the documented 200000 cap and succeeds at the boundary (C8)", async () => {
    const aboveCap = await runCliWithExit(
      ["grep", "--json", "--root", tsRoot, "--pattern", "helperFunction", "--max-hits", "200001"],
      process.cwd(),
    );
    expect(aboveCap.exitCode).toBe(2);
    expect(aboveCap.stderr).toContain('Invalid --max-hits value "200001". Expected an integer from 1 to 200000.');

    const atCap = await runCliWithExit(
      ["grep", "--json", "--root", tsRoot, "--pattern", "helperFunction", "--max-hits", "200000"],
      process.cwd(),
    );
    expect(atCap.exitCode).toBeUndefined();
    expect(() => JSON.parse(atCap.stdout)).not.toThrow();

    const defaultBound = await runCliWithExit(
      ["grep", "--json", "--root", tsRoot, "--pattern", "helperFunction"],
      process.cwd(),
    );
    expect(defaultBound.exitCode).toBeUndefined();
    expect(() => JSON.parse(defaultBound.stdout)).not.toThrow();
  });

  it("grep honors .gitignore and additive scan globs", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-cli-grep-scan-"));
    const appFile = path.join(tmpDir, "src", "app.ts");
    const specFile = path.join(tmpDir, "src", "app.spec.ts");
    const ignoredFile = path.join(tmpDir, "src", "generated.ts");
    const jsFile = path.join(tmpDir, "src", "legacy.js");

    await fsp.mkdir(path.dirname(appFile), { recursive: true });
    await fsp.writeFile(path.join(tmpDir, ".gitignore"), "src/generated.ts\n", "utf8");
    await fsp.writeFile(appFile, "export const marker = 1;\n", "utf8");
    await fsp.writeFile(specFile, "export const marker = 2;\n", "utf8");
    await fsp.writeFile(ignoredFile, "export const marker = 3;\n", "utf8");
    await fsp.writeFile(jsFile, "export const marker = 4;\n", "utf8");

    const stdout = await runCliCommand([
      "grep",
      "--json",
      "--root",
      tmpDir,
      "--pattern",
      "marker",
      "--include-glob",
      "src/**/*.ts",
      "--ignore-glob",
      "src/**/*.spec.ts",
    ]);
    const envelope = JSON.parse(stdout) as { items: Array<{ file: string }> };

    expect(envelope.items.map((hit) => normalize(hit.file))).toEqual([normalize(path.relative(tmpDir, appFile))]);
  });

  it("documents pretty output for Tree-sitter grep queries", async () => {
    const help = await runCliCommand(["help", "grep"]);

    expect(help).toContain("codegraph grep --query <tree-sitter-query> [--root <path>] [--json | --pretty]");
  });

  it("grep rejects ambiguous usage (both --query and --pattern)", async () => {
    await expect(
      runCliCommand(["grep", "--json", "--root", tsRoot, "--query", "(identifier) @id", "--pattern", "foo"]),
    ).rejects.toThrow(/Usage: codegraph grep/i);
  });

  it("search returns ranked agent-ready results", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cli-search-"));
    await fsp.writeFile(
      path.join(root, "auth.ts"),
      "export function validateUser(token: string) { return !!token.length; }\n",
    );
    await fsp.writeFile(
      path.join(root, "main.ts"),
      "import { validateUser } from './auth';\nexport const ok = validateUser('token');\n",
    );

    const stdout = await runCliCommand(["search", "validate user", "--root", root, "--json"]);
    const response = JSON.parse(stdout) as {
      results: Array<{
        label: string;
        rankReasons: string[];
        followUps: Array<{ tool: string; arguments: Record<string, unknown> }>;
      }>;
    };

    expect(response.results[0]?.label).toContain("validateUser");
    expect(response.results[0]?.rankReasons.length).toBeGreaterThan(0);
    expect(response.results[0]?.followUps.some((followUp) => followUp.tool === "refs")).toBeTruthy();
  });

  it("orient returns compact first-turn context", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cli-orient-"));
    await fsp.mkdir(path.join(root, "src"), { recursive: true });
    await fsp.writeFile(path.join(root, "src", "run.ts"), "export function run() { return 1; }\n");

    const stdout = await runCliCommand(["orient", "src", "--root", root, "--budget", "small", "--json"]);
    const response = JSON.parse(stdout) as {
      schemaVersion: number;
      focus: Array<{ file?: string }>;
      tree: Array<{ path: string }>;
    };

    expect(response.schemaVersion).toBe(2);
    expect(response.tree.some((entry) => entry.path === "src/run.ts")).toBeTruthy();
    expect(response.focus.some((focus) => focus.file === "src/run.ts")).toBeTruthy();
  });

  it("orient treats a single positional as an include root", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cli-orient-single-root-"));
    await fsp.mkdir(path.join(root, "src"), { recursive: true });
    await fsp.mkdir(path.join(root, "docs"), { recursive: true });
    await fsp.writeFile(path.join(root, "src", "run.ts"), "export function run() { return 1; }\n");
    await fsp.writeFile(path.join(root, "docs", "guide.md"), "# Guide\n");

    const stdout = await runCliCommandDetailed(["orient", "src", "--budget", "small", "--json"], undefined, root);
    const response = JSON.parse(stdout.stdout) as {
      tree: Array<{ path: string }>;
      focus: Array<{ file?: string }>;
      summary: string[];
    };

    expect(response.tree.some((entry) => entry.path === "src/run.ts")).toBeTruthy();
    expect(response.tree.some((entry) => entry.path === "docs/guide.md")).toBeFalsy();
    expect(response.focus.some((focus) => focus.file === "src/run.ts")).toBeTruthy();
    expect(response.focus.some((focus) => focus.file === "docs/guide.md")).toBeFalsy();
    expect(response.summary).toContain("1 file(s) in scope.");
  });

  it("rejects a lone non-directory positional instead of silently scanning cwd (C4)", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cli-root-policy-"));
    await fsp.mkdir(path.join(root, "src"), { recursive: true });
    await fsp.writeFile(path.join(root, "src", "file.ts"), "export const marker = 1;\n");

    const missing = await runCliWithExit(["graph", "does-not-exist-xyz", "--json"], root);
    expect(missing.exitCode).toBe(2);
    expect(missing.stderr).toContain('Invalid graph path "does-not-exist-xyz"');
    expect(missing.stdout).toBe("");

    const notADirectory = await runCliWithExit(["graph", "src/file.ts", "--json"], root);
    expect(notADirectory.exitCode).toBe(2);
    expect(notADirectory.stderr).toContain('Invalid graph path "src/file.ts"');
    expect(notADirectory.stdout).toBe("");

    const inspectMissing = await runCliWithExit(["inspect", "missing", "--json"], root);
    expect(inspectMissing.exitCode).toBe(2);
    expect(inspectMissing.stderr).toContain('Invalid inspect path "missing"');
    expect(inspectMissing.stdout).toBe("");
  });

  it.runIf(process.platform === "win32")(
    "normalizes slash- and backslash-prefixed --root paths before path confinement (C5, probe V10)",
    async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cli-root-normalize-"));
      await fsp.writeFile(path.join(root, "a.ts"), "export const marker = 1;\n");
      // Strip the drive letter to build a path Node resolves against the current drive.
      // Invoke with cwd on the same drive as `root` so the injected drive is correct
      // regardless of which drive the OS temp directory happens to live on.
      const driveRelativeRoot = normalize(root).replace(/^[A-Za-z]:/, "");
      const backslashDriveRelativeRoot = driveRelativeRoot.replaceAll("/", "\\");

      for (const candidate of [driveRelativeRoot, backslashDriveRelativeRoot]) {
        const result = await runCliCommandDetailed(["index", "--root", candidate, "--json"], undefined, root);
        const parsed = JSON.parse(result.stdout) as { files: number };
        expect(parsed.files).toBe(1);
      }
    },
  );

  it("orient prints compact pretty output", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cli-orient-pretty-"));
    await fsp.mkdir(path.join(root, "src"), { recursive: true });
    await fsp.writeFile(path.join(root, "src", "run.ts"), "export function run() { return 1; }\n");

    const stdout = await runCliCommand(["orient", "src", "--root", root, "--budget", "small", "--pretty"]);

    expect(stdout).toContain("Summary");
    expect(stdout).toContain("Start here");
    expect(stdout).toContain("Tree");
    expect(stdout).toContain("Recommended next");
    expect(stdout).toContain("Inspect a listed path: codegraph packet get <path>");
    expect(stdout).toContain("src/run.ts");
    expect(stdout).not.toContain("codegraph packet get src/run.ts");
  });

  it("packet get returns a bounded packet for file paths", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cli-packet-"));
    await fsp.mkdir(path.join(root, "src"), { recursive: true });
    await fsp.writeFile(path.join(root, "src", "run.ts"), "export function run() { return 1; }\n");

    const stdout = await runCliCommand(["packet", "get", "src/run.ts", "--root", root, "--json"]);
    const response = JSON.parse(stdout) as {
      schemaVersion: number;
      kind: string;
      packet: { target: { file?: string } };
    };

    expect(response.schemaVersion).toBe(2);
    expect(response.kind).toBe("file");
    expect(response.packet.target.file).toBe("src/run.ts");

    const handleStdout = await runCliCommand(["packet", "get", "file:src%2Frun.ts", "--root", root, "--json"]);
    const handleResponse = JSON.parse(handleStdout) as {
      schemaVersion: number;
      kind: string;
      packet: { target: { file?: string } };
    };
    expect(handleResponse.schemaVersion).toBe(2);
    expect(handleResponse.kind).toBe("file");
    expect(handleResponse.packet.target.file).toBe("src/run.ts");
  });

  it("packet get reports unresolved file targets", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cli-packet-invalid-"));

    await expect(runCliCommandDetailed(["packet", "--json", "get", "bogus:thing", "--root", root])).rejects.toThrow(
      "Packet target did not resolve: bogus:thing",
    );
  });

  it("explain returns compact architecture context", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cli-explain-"));
    await fsp.writeFile(path.join(root, "auth.ts"), "export function validateUser(id: number) { return id > 0; }\n");
    await fsp.writeFile(
      path.join(root, "api.ts"),
      "import { validateUser } from './auth';\nexport const ok = validateUser(1);\n",
    );

    const stdout = await runCliCommand(["explain", "auth.ts", "--root", root, "--json"]);
    const response = JSON.parse(stdout) as {
      target: { file: string };
      symbols: Array<{ name: string }>;
      reverseDependencies: Array<{ file: string }>;
    };

    expect(response.target.file).toBe("auth.ts");
    expect(response.symbols.some((symbol) => symbol.name === "validateUser")).toBeTruthy();
    expect(response.reverseDependencies.some((entry) => entry.file === "api.ts")).toBeTruthy();
  });

  it("explain accepts space-separated --max-symbols values", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cli-explain-symbol-limit-"));
    await fsp.writeFile(path.join(root, "many.ts"), "export const one = 1;\nexport const two = 2;\n");

    const stdout = await runCliCommand(["explain", "many.ts", "--root", root, "--max-symbols", "1", "--json"]);
    const response = JSON.parse(stdout) as {
      target: { file: string };
      symbols: Array<{ name: string }>;
      limits: { symbols: number };
    };

    expect(response.target.file).toBe("many.ts");
    expect(response.symbols).toHaveLength(1);
    expect(response.limits.symbols).toBe(1);
  });

  it("explain requires a complete changed-context range", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cli-explain-range-"));
    await fsp.writeFile(path.join(root, "auth.ts"), "export const ok = 1;\n");

    await expect(runCliCommandDetailed(["explain", "auth.ts", "--root", root, "--changed-context"])).rejects.toThrow(
      /--changed-context requires --base and --head/,
    );
  });

  it("artifact build writes an agent-ready artifact bundle", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cli-artifact-"));
    const outDir = path.join(root, "out");
    await fsp.writeFile(path.join(root, "auth.ts"), "export function validateUser(id: number) { return id > 0; }\n");

    const stdout = await runCliCommand(["artifact", "build", "--root", root, "--out", outDir, "--json"]);
    const result = JSON.parse(stdout) as { manifestPath: string; artifacts: Record<string, string> };

    expect(result.manifestPath.endsWith("manifest.json")).toBeTruthy();
    expect(result.artifacts.sqlite).toBe("codegraph.sqlite");
    expect(await fsp.stat(path.join(outDir, "manifest.json"))).toBeTruthy();
  });

  it("drift CLI prints JSON and honors fail-on policy", async () => {
    const root = await createTwoCommitCycleProject("codegraph-drift-cli-", git);
    try {
      const json = await runCliCommand([
        "drift",
        "src",
        "--root",
        root,
        "--base",
        "HEAD~1",
        "--head",
        "HEAD",
        "--json",
      ]);
      const failed = await runCliWithExit(
        ["drift", "src", "--root", root, "--base", "HEAD~1", "--head", "HEAD", "--fail-on", "new-cycle"],
        root,
      );

      expect(JSON.parse(json)).toMatchObject({ schemaVersion: 1 });
      expect(failed.exitCode).toBe(1);
      expect(failed.stdout).toContain("new-cycle");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("drift emits JSON output when explicitly requested", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-drift-cli-default-json-"));
    try {
      await fsp.mkdir(path.join(root, "src"), { recursive: true });
      await fsp.writeFile(path.join(root, "src", "a.ts"), "export function a() { return 1; }\n", "utf8");
      git(root, ["init"]);
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);

      const stdout = await runCliCommand([
        "drift",
        "--json",
        "src",
        "--root",
        root,
        "--base",
        "HEAD",
        "--head",
        "WORKTREE",
      ]);

      expect(JSON.parse(stdout)).toMatchObject({ schemaVersion: 1 });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("drift JSON output takes precedence over pretty output", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-drift-cli-json-precedence-"));
    try {
      await fsp.mkdir(path.join(root, "src"), { recursive: true });
      await fsp.writeFile(path.join(root, "src", "a.ts"), "export function a() { return 1; }\n", "utf8");
      git(root, ["init"]);
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);

      const explicitJson = await runCliCommand([
        "drift",
        "src",
        "--root",
        root,
        "--base",
        "HEAD",
        "--head",
        "WORKTREE",
        "--json",
        "--pretty",
      ]);

      expect(JSON.parse(explicitJson)).toMatchObject({ schemaVersion: 1, format: "full" });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("drift CLI supports graph edge filtering", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-drift-cli-graph-edges-"));
    try {
      await fsp.mkdir(path.join(root, "src"), { recursive: true });
      await fsp.writeFile(path.join(root, "src", "a.ts"), "export function a() { return 1; }\n", "utf8");
      git(root, ["init"]);
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);
      await fsp.writeFile(
        path.join(root, "src", "b.ts"),
        "import { a } from './a';\nexport function b() { return a(); }\n",
        "utf8",
      );
      await fsp.writeFile(
        path.join(root, "src", "a.ts"),
        "import { b } from './b';\nexport function a() { return b(); }\n",
        "utf8",
      );
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "head"]);

      const summary = JSON.parse(
        await runCliCommand([
          "drift",
          "--json",
          "src",
          "--root",
          root,
          "--base",
          "HEAD~1",
          "--head",
          "HEAD",
          "--graph-edges",
          "summary",
        ]),
      ) as { findings: Array<{ kind: string; details?: { count?: number } }> };
      const off = JSON.parse(
        await runCliCommand([
          "drift",
          "--json",
          "src",
          "--root",
          root,
          "--base",
          "HEAD~1",
          "--head",
          "HEAD",
          "--graph-edges",
          "off",
        ]),
      ) as { findings: Array<{ kind: string }> };

      expect(
        summary.findings.some((finding) => finding.kind === "graph-edge-added" && finding.details?.count === 1),
      ).toBe(true);
      expect(off.findings.some((finding) => finding.kind === "graph-edge-added")).toBe(false);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("drift CLI supports public API filtering", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-drift-cli-public-api-"));
    try {
      await fsp.mkdir(path.join(root, "src"), { recursive: true });
      await fsp.writeFile(path.join(root, "src", "api.ts"), "export function oldName() { return 1; }\n", "utf8");
      git(root, ["init"]);
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);
      await fsp.writeFile(path.join(root, "src", "api.ts"), "export function newName() { return 2; }\n", "utf8");
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "head"]);

      const removals = JSON.parse(
        await runCliCommand([
          "drift",
          "--json",
          "src",
          "--root",
          root,
          "--base",
          "HEAD~1",
          "--head",
          "HEAD",
          "--public-api",
          "removals",
        ]),
      ) as { findings: Array<{ kind: string }> };
      const off = JSON.parse(
        await runCliCommand([
          "drift",
          "--json",
          "src",
          "--root",
          root,
          "--base",
          "HEAD~1",
          "--head",
          "HEAD",
          "--public-api",
          "off",
        ]),
      ) as { findings: Array<{ kind: string }> };

      expect(removals.findings.some((finding) => finding.kind === "public-api-removal")).toBe(true);
      expect(removals.findings.some((finding) => finding.kind === "public-api-addition")).toBe(false);
      expect(off.findings.some((finding) => finding.kind.startsWith("public-api"))).toBe(false);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects using both --base and --base-artifact", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-drift-cli-conflict-"));
    try {
      await fsp.mkdir(path.join(root, "src"), { recursive: true });
      await fsp.writeFile(path.join(root, "src", "a.ts"), "export const value = 1;\n", "utf8");
      const baselineDir = path.join(root, "baseline");
      await runCliCommand(["artifact", "build", "--root", root, "--out", baselineDir, "--json"]);

      const result = await runCliWithExit(
        ["drift", "src", "--root", root, "--base", "HEAD~1", "--base-artifact", baselineDir, "--json"],
        root,
      );

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("either --base or --base-artifact");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("drift reports invalid git refs without a stack trace", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-drift-cli-invalid-ref-"));
    try {
      await fsp.mkdir(path.join(root, "src"), { recursive: true });
      await fsp.writeFile(path.join(root, "src", "a.ts"), "export const value = 1;\n", "utf8");
      git(root, ["init"]);
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);

      const result = await runCliWithExit(
        ["drift", "src", "--root", root, "--base", "definitely-not-a-real-ref"],
        root,
      );

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("definitely-not-a-real-ref");
      expect(result.stderr).not.toContain("at analyzeArchitectureDrift");
      expect(result.stderr).not.toContain("node:child_process");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("drift treats a single positional path as an include root", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-drift-cli-root-"));
    try {
      await fsp.mkdir(path.join(root, "src"), { recursive: true });
      await fsp.writeFile(
        path.join(root, "src", "a.ts"),
        "import { b } from './b'; export function a() { return b(); }\n",
        "utf8",
      );
      await fsp.writeFile(path.join(root, "src", "b.ts"), "export function b() { return 1; }\n", "utf8");
      git(root, ["init"]);
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);
      await fsp.writeFile(
        path.join(root, "src", "b.ts"),
        "import { a } from './a'; export function b() { return a(); }\n",
        "utf8",
      );
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "head"]);

      const json = await runCliCommandDetailed(
        ["drift", "./src", "--base", "HEAD~1", "--head", "HEAD", "--json"],
        undefined,
        root,
      );

      expect(JSON.parse(json.stdout)).toMatchObject({ schemaVersion: 1 });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("artifact build treats --sqlite as a boolean artifact selector", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cli-artifact-sqlite-"));
    const outDir = path.join(root, "out");
    await fsp.writeFile(path.join(root, "auth.ts"), "export function validateUser(id: number) { return id > 0; }\n");

    const stdout = await runCliCommand([
      "artifact",
      "build",
      "--root",
      root,
      "--out",
      outDir,
      "--sqlite",
      "--graph-json",
      "--json",
    ]);
    const result = JSON.parse(stdout) as { artifacts: Record<string, string | undefined> };

    expect(result.artifacts).toEqual({
      sqlite: "codegraph.sqlite",
      graphJson: "graph.json",
    });
    expect(await fsp.stat(path.join(outDir, "codegraph.sqlite"))).toBeTruthy();
    expect(await fsp.stat(path.join(outDir, "graph.json"))).toBeTruthy();
    await expect(fsp.stat(path.join(outDir, "CODEGRAPH_REPORT.md"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fsp.stat(path.join(outDir, "questions.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("runs the documented bare 'artifact --sqlite' invocation without an explicit 'build' subcommand (C1)", async () => {
    // Matches docs/cli.md's documented form: `codegraph artifact --sqlite --root . --out ... --json`.
    // At base commit a9c6b220, isCliValueOption only treated --sqlite as a boolean flag when
    // positionals[0] === "build", so this exact bare invocation died with
    // "Missing value for --sqlite option" instead of building an artifact.
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cli-artifact-bare-sqlite-"));
    const outDir = path.join(root, "out");
    await fsp.writeFile(path.join(root, "auth.ts"), "export function validateUser(id: number) { return id > 0; }\n");

    const stdout = await runCliCommand(["artifact", "--sqlite", "--root", root, "--out", outDir, "--json"]);
    const result = JSON.parse(stdout) as { artifacts: Record<string, string | undefined> };

    expect(result.artifacts).toEqual({ sqlite: "codegraph.sqlite" });
    expect(await fsp.stat(path.join(outDir, "codegraph.sqlite"))).toBeTruthy();
  });

  it("grep CLI pretty output renders compact line-oriented hits", async () => {
    const stdout = await runCliCommand(["grep", "helperFunction", "--root", tsRoot]);
    expect(stdout).toContain(".ts:");
    expect(stdout).toContain("helperFunction");
    expect(stdout).toContain("export function helperFunction");
    expect(stdout).not.toContain('"file"');
    expect(stdout).not.toContain("\n\n\n");
  });
});

describe("textGrep API", () => {
  it("returns normalized relative paths and match locations", async () => {
    const root = readOnlySamplePath("typescript");
    const hits = await textGrep(root, "helperFunction", ["**/*.ts"], {
      maxHits: 50,
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => !h.file.includes("\\"))).toBe(true);
    expect(hits.every((h) => h.line >= 1 && h.column >= 1)).toBe(true);
  });
});

const multiLanguageDiff = `diff --git a/rust/main.rs b/rust/main.rs
index e69de29..4b825dc 100644
--- a/rust/main.rs
+++ b/rust/main.rs
@@
 mod utils;
 mod helpers;

 use utils::helper_function;
+use helpers::helper_from_helpers;
 use helpers::helper_from_helpers;

 fn main() {
     helper_function();
     helper_from_helpers();
 }
diff --git a/java/main.java b/java/main.java
index e69de29..4b825dc 100644
--- a/java/main.java
+++ b/java/main.java
@@
 package main;

 import utils.Utils;
 import helpers.Helpers;

 public class Main {
   public static void main(String[] args) {
     Utils.helperFunction();
     new Utils.UtilityClass();
     Helpers.helperFromHelpers();
+    Helpers.helperFromHelpers();
   }
 }
`;

function initGitRepo(root: string): void {
  git(root, ["init"]);
  git(root, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(root, ["config", "core.autocrlf", "false"]);
}

describe("CLI flows", () => {
  it("emits a structured file graph with --json", async () => {
    const stdout = await runCliCommand(["graph", "--json", "--stdout", sampleRoot]);
    const graph = JSON.parse(stdout);

    expect(graph.files).toBeInstanceOf(Array);
    expect(graph.fileEdges).toBeInstanceOf(Array);
    expect(graph.symbols).toBeUndefined();
  });

  it("handles raw diffs touching multiple languages", async () => {
    const root = await mkTmpDir("dg-multi-lang-");
    const rustDir = path.join(root, "rust");
    const javaDir = path.join(root, "java");
    await fsp.mkdir(rustDir, { recursive: true });
    await fsp.mkdir(javaDir, { recursive: true });
    await fsp.writeFile(path.join(rustDir, "main.rs"), "fn main() {}", "utf8");
    await fsp.writeFile(path.join(javaDir, "main.java"), "public class Main {}", "utf8");

    const stdout = await runCliCommand(["impact", "--json", root, "--provider", "raw"], multiLanguageDiff);
    const report = JSON.parse(stdout);

    expect(report.changedFiles.length).toBeGreaterThanOrEqual(2);
    expect(report.changedFiles.some((entry: { file: string }) => entry.file === "rust/main.rs")).toBe(true);
    expect(report.changedFiles.some((entry: { file: string }) => entry.file === "java/main.java")).toBe(true);
    expect(report.schemaVersion).toBe(1);
    expect(report.format).toBe("full");
    expect(Array.isArray(report.impacted)).toBe(true);
  });

  it("impact CLI full JSON payload includes explicit schema metadata", async () => {
    const root = await mkTmpDir("dg-impact-full-");
    await fsp.writeFile(path.join(root, "main.ts"), "export function helper() { return 1; }\n", "utf8");
    const diffText = `diff --git a/main.ts b/main.ts
index 1111111..2222222 100644
--- a/main.ts
+++ b/main.ts
@@ -1 +1 @@
-export function helper() { return 0; }
+export function helper() { return 1; }
`;

    const stdout = await runCliCommand(["impact", "--json", root, "--provider", "raw"], diffText);
    const report = JSON.parse(stdout) as {
      changedFiles: Array<{ file: string }>;
      changedSymbols: Array<{ file: string; name: string }>;
      impacted: Array<{ file: string }>;
      schemaVersion?: number;
      format?: string;
    };

    expect(report.changedFiles.length).toBeGreaterThan(0);
    expect(typeof report.changedFiles[0]?.file).toBe("string");
    expect(Array.isArray(report.changedSymbols)).toBe(true);
    expect(Array.isArray(report.impacted)).toBe(true);
    expect(report.schemaVersion).toBe(1);
    expect(report.format).toBe("full");
  });

  it("impact CLI accepts WORKTREE as a git-provider head sentinel", async () => {
    const root = await mkTmpDir("dg-impact-worktree-");
    initGitRepo(root);
    await fsp.writeFile(path.join(root, "main.ts"), "export const value = 1;\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);

    await fsp.writeFile(path.join(root, "main.ts"), "export const value = 2;\n", "utf8");

    const stdout = await runCliCommand([
      "impact",
      "--json",
      root,
      "--provider",
      "git",
      "--base",
      "HEAD",
      "--head",
      "WORKTREE",
    ]);
    const report = JSON.parse(stdout) as {
      changedFiles: Array<{ file: string }>;
      schemaVersion?: number;
      format?: string;
    };

    expect(report.changedFiles.map((entry) => entry.file)).toEqual(["main.ts"]);
    expect(report.schemaVersion).toBe(1);
    expect(report.format).toBe("full");
  });

  it("impact CLI applies codegraph.config.json discovery ignores to raw diff changed files", async () => {
    const root = await mkTmpDir("dg-impact-config-ignore-");
    await fsp.mkdir(path.join(root, "src"), { recursive: true });
    await fsp.mkdir(path.join(root, "tests", "samples"), { recursive: true });
    await fsp.writeFile(
      path.join(root, "codegraph.config.json"),
      JSON.stringify({ discovery: { ignoreGlobs: ["tests/samples/**"] } }),
      "utf8",
    );
    await fsp.writeFile(path.join(root, "src", "main.ts"), "export const main = 1;\n", "utf8");
    await fsp.writeFile(path.join(root, "tests", "samples", "fixture.ts"), "export const fixture = 1;\n", "utf8");
    const diffText = [
      "diff --git a/src/main.ts b/src/main.ts",
      "index 1111111..2222222 100644",
      "--- a/src/main.ts",
      "+++ b/src/main.ts",
      "@@ -1 +1 @@",
      "-export const main = 0;",
      "+export const main = 1;",
      "diff --git a/tests/samples/fixture.ts b/tests/samples/fixture.ts",
      "index 3333333..4444444 100644",
      "--- a/tests/samples/fixture.ts",
      "+++ b/tests/samples/fixture.ts",
      "@@ -1 +1 @@",
      "-export const fixture = 0;",
      "+export const fixture = 1;",
      "",
    ].join("\n");

    const stdout = await runCliCommand(["impact", "--json", root, "--provider", "raw"], diffText);
    const report = JSON.parse(stdout) as {
      changedFiles: Array<{ file: string }>;
      diagnostics?: { changedFilesIgnored?: number };
    };

    expect(report.changedFiles.map((entry) => entry.file)).toEqual(["src/main.ts"]);
    expect(report.diagnostics?.changedFilesIgnored).toBe(1);
  });

  it("review CLI accepts WORKTREE as a git head sentinel", async () => {
    const root = await mkTmpDir("dg-review-worktree-");
    initGitRepo(root);
    await fsp.writeFile(path.join(root, "main.ts"), "export function value() { return 1; }\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);

    await fsp.writeFile(path.join(root, "main.ts"), "export function value() { return 2; }\n", "utf8");

    const stdout = await runCliCommand(["review", "--json", "--root", root, "--base", "HEAD", "--head", "WORKTREE"]);
    const report = JSON.parse(stdout) as {
      status?: string;
      changedFiles: Array<{ file: string }>;
      base?: string;
      head?: string;
    };

    expect(report.status).toBe("ok");
    expect(report.changedFiles.map((entry) => entry.file)).toEqual(["main.ts"]);
    expect(report.base).toBe("HEAD");
    expect(report.head).toBe("WORKTREE");
  });

  it("review CLI defaults to disk cache while preserving explicit cache off", async () => {
    const root = await mkTmpDir("dg-review-cache-default-");
    initGitRepo(root);
    await fsp.writeFile(path.join(root, "main.ts"), "export function value() { return 1; }\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);
    await fsp.writeFile(path.join(root, "main.ts"), "export function value() { return 2; }\n", "utf8");
    const reportDir = await mkTmpDir("dg-review-cache-report-");
    const diskReportPath = path.join(reportDir, "disk.json");
    const offReportPath = path.join(reportDir, "off.json");
    const args = ["review", "--root", root, "--base", "HEAD", "--head", "WORKTREE", "--report", "--report-file"];

    await runCliCommand([...args, diskReportPath]);
    const diskReport = JSON.parse(await fsp.readFile(diskReportPath, "utf8")) as {
      review?: { indexReport?: { cache?: { mode: string }; files?: { parsed?: number } } };
    };
    await runCliCommand([...args, offReportPath, "--cache", "off"]);
    const offReport = JSON.parse(await fsp.readFile(offReportPath, "utf8")) as {
      review?: { indexReport?: { cache?: { mode: string }; files?: { parsed?: number } } };
    };

    expect(diskReport.review?.indexReport?.cache?.mode).toBe("disk");
    expect(offReport.review?.indexReport?.files?.parsed ?? 0).toBeGreaterThan(0);
  });

  it("review CLI applies codegraph.config.json discovery ignores to git changed files", async () => {
    const root = await mkTmpDir("dg-review-config-ignore-");
    initGitRepo(root);
    await fsp.mkdir(path.join(root, "src"), { recursive: true });
    await fsp.mkdir(path.join(root, "tests", "samples"), { recursive: true });
    await fsp.writeFile(
      path.join(root, "codegraph.config.json"),
      JSON.stringify({ discovery: { ignoreGlobs: ["tests/samples/**"] } }),
      "utf8",
    );
    await fsp.writeFile(path.join(root, "src", "main.ts"), "export function value() { return 1; }\n", "utf8");
    await fsp.writeFile(
      path.join(root, "tests", "samples", "fixture.ts"),
      "export function fixture() { return 1; }\n",
      "utf8",
    );
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);

    await fsp.writeFile(path.join(root, "src", "main.ts"), "export function value() { return 2; }\n", "utf8");
    await fsp.writeFile(
      path.join(root, "tests", "samples", "fixture.ts"),
      "export function fixture() { return 2; }\n",
      "utf8",
    );

    const stdout = await runCliCommand(["review", "--json", "--root", root, "--base", "HEAD", "--head", "WORKTREE"]);
    const report = JSON.parse(stdout) as {
      status?: string;
      changedFiles: Array<{ file: string }>;
    };

    expect(report.status).toBe("ok");
    expect(report.changedFiles.map((entry) => entry.file)).toEqual(["src/main.ts"]);
  });

  it("review CLI prints a compact human summary by default", async () => {
    const root = await mkTmpDir("dg-review-summary-");
    initGitRepo(root);
    await fsp.writeFile(path.join(root, "main.ts"), "export function value() { return 1; }\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);

    await fsp.writeFile(path.join(root, "main.ts"), "export function value() { return 2; }\n", "utf8");

    const stdout = await runCliCommand(["review", "--root", root, "--base", "HEAD", "--head", "WORKTREE"]);

    expect(stdout.startsWith("Review Summary")).toBe(true);
    expect(stdout).toContain("Status: ok");
    expect(stdout).toContain("Files changed: 1");
    expect(stdout).toContain("Symbols changed:");
    expect(stdout).toContain("Candidate tests:");
    expect(stdout).toContain("Risk:");
    expect(stdout).toContain("Changed files:");
    expect(stdout).toContain("main.ts");
    expect(stdout).toContain("Review tasks:");
    expect(stdout).toContain("review-summary");
    expect(stdout).not.toContain('"projectFiles"');
  });

  it("review CLI keeps structured duplicate tasks and duplicate summary leads aligned", async () => {
    const root = await mkTmpDir("dg-review-summary-duplicates-");
    initGitRepo(root);
    const srcDir = path.join(root, "src");
    await fsp.mkdir(srcDir, { recursive: true });
    const source = [
      "export function normalizeRows(rows: Array<{ amount: number; tax: number }>) {",
      "  const totals: number[] = [];",
      "  const labels: string[] = [];",
      "  for (const row of rows) {",
      "    const subtotal = row.amount + row.tax;",
      "    const rounded = Math.round(subtotal * 100) / 100;",
      '    const label = rounded > 100 ? "large" : "small";',
      "    labels.push(label);",
      "    totals.push(rounded);",
      "  }",
      '  return totals.map((value, index) => labels[index] + ":" + value.toFixed(2)).join(",");',
      "}",
      "",
    ].join("\n");
    await fsp.writeFile(path.join(srcDir, "a.ts"), source, "utf8");
    await fsp.writeFile(path.join(srcDir, "b.ts"), source, "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);
    await fsp.writeFile(path.join(srcDir, "a.ts"), source.replace("large", "huge"), "utf8");
    const reviewArgs = ["review", "--root", root, "--base", "HEAD", "--head", "WORKTREE"];

    const structured = JSON.parse(await runCliCommand([...reviewArgs, "--json"])) as {
      reviewTasks: Array<{ reason: string }>;
    };
    const summary = await runCliCommand([...reviewArgs, "--duplicates", "all"]);

    expect(structured.reviewTasks.some((task) => task.reason === "duplicate-sibling")).toBe(true);
    expect(summary).toContain("duplicate-sibling");
    expect(summary).toContain("Duplicate leads:");
    expect(summary).toContain("src/a.ts");
    expect(summary).toContain("src/b.ts");
  });

  it("review CLI summary prints call compatibility hints without symbol details", async () => {
    const root = await mkTmpDir("dg-review-summary-call-compat-");
    const srcDir = path.join(root, "src");
    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(path.join(srcDir, "api.ts"), "export function helper(a = 1) { return a; }\n", "utf8");
    await fsp.writeFile(
      path.join(srcDir, "main.ts"),
      'import { helper } from "./api";\nexport const value = helper("x");\n',
      "utf8",
    );
    initGitRepo(root);
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);

    await fsp.writeFile(
      path.join(srcDir, "api.ts"),
      "export function helper(a = 1, b: string) { return b; }\n",
      "utf8",
    );

    const stdout = await runCliCommand(["review", "--root", root, "--base", "HEAD", "--head", "WORKTREE"]);

    expect(stdout).toContain("Call compatibility:");
    expect(stdout).toContain("helper:");
    expect(stdout).toContain("passes 1 argument; new signature requires 2");
  });

  it("review CLI accepts space-separated --max-callsites values", async () => {
    const root = await mkTmpDir("dg-review-cli-callsites-");
    const srcDir = path.join(root, "src");
    await fsp.mkdir(srcDir, { recursive: true });
    const featureFile = path.join(srcDir, "feature.ts");
    const consumerFile = path.join(srcDir, "consumer.ts");
    await fsp.writeFile(
      featureFile,
      ["export function greet(name: string) {", "  return `hi ${name}`;", "}", ""].join("\n"),
      "utf8",
    );
    await fsp.writeFile(
      consumerFile,
      ["import { greet } from './feature';", "", "export function run() {", "  return greet('world');", "}", ""].join(
        "\n",
      ),
      "utf8",
    );
    initGitRepo(root);
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);

    await fsp.writeFile(
      featureFile,
      ["export function greet(name: string) {", "  return `hello ${name}`;", "}", ""].join("\n"),
      "utf8",
    );

    const stdout = await runCliCommand([
      "review",
      "--json",
      "--root",
      root,
      "--base",
      "HEAD",
      "--head",
      "WORKTREE",
      "--include-symbol-details",
      "--max-callsites",
      "0",
    ]);
    const report = JSON.parse(stdout) as {
      changedFiles: Array<{ file: string; symbols?: Array<{ name: string; callsites?: unknown[] }> }>;
    };
    const changedFile = report.changedFiles.find((entry) => entry.file === "src/feature.ts");
    const greet = changedFile?.symbols?.find((symbol) => symbol.name === "greet");

    expect(greet).toBeDefined();
    expect(greet?.callsites).toBeUndefined();
  });

  it("review CLI rejects invalid numeric limits", async () => {
    const root = await mkTmpDir("dg-review-cli-invalid-number-");
    initGitRepo(root);
    await fsp.writeFile(path.join(root, "main.ts"), "export function value() { return 1; }\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);

    await fsp.writeFile(path.join(root, "main.ts"), "export function value() { return 2; }\n", "utf8");

    await expect(
      runCliCommand([
        "review",
        "--json",
        "--root",
        root,
        "--base",
        "HEAD",
        "--head",
        "WORKTREE",
        "--max-tests",
        "nope",
      ]),
    ).rejects.toThrow(/Invalid --max-tests value "nope"/i);
  });

  it("review summary groups candidate tests by confidence without listing low-confidence fallbacks", async () => {
    const root = await mkTmpDir("dg-review-summary-candidates-");
    const srcDir = path.join(root, "src");
    const testsDir = path.join(root, "tests");
    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.mkdir(testsDir, { recursive: true });
    await fsp.writeFile(path.join(srcDir, "feature.ts"), "export function value() { return 1; }\n", "utf8");
    await fsp.writeFile(
      path.join(testsDir, "feature.test.ts"),
      "import { value } from '../src/feature';\nvalue();\n",
      "utf8",
    );
    for (let index = 1; index <= 3; index++) {
      await fsp.writeFile(
        path.join(testsDir, `pattern-${index}.test.ts`),
        `expect(${index}).toBe(${index});\n`,
        "utf8",
      );
    }
    initGitRepo(root);
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);

    await fsp.writeFile(path.join(srcDir, "feature.ts"), "export function value() { return 2; }\n", "utf8");

    const stdout = await runCliCommand([
      "review",
      "--root",
      root,
      "--base",
      "HEAD",
      "--head",
      "WORKTREE",
      "--max-tests",
      "4",
    ]);

    expect(stdout).toContain("Candidate tests: 4 (high: 1, medium: 0, low: 3)");
    expect(stdout).toContain("High-confidence tests:");
    expect(stdout).toContain("- tests/feature.test.ts: importsChanged");
    expect(stdout).toContain("Low-confidence pattern matches: 3 available as breadth hints in full JSON.");
    expect(stdout).not.toContain("- tests/pattern-1.test.ts");
  });

  it("review summary condenses low-confidence-only test candidates", async () => {
    const root = await mkTmpDir("dg-review-summary-low-only-");
    const docsDir = path.join(root, "docs");
    const testsDir = path.join(root, "tests");
    await fsp.mkdir(docsDir, { recursive: true });
    await fsp.mkdir(testsDir, { recursive: true });
    await fsp.writeFile(path.join(docsDir, "guide.md"), "# Guide\n\nInitial text.\n", "utf8");
    for (let index = 1; index <= 3; index++) {
      await fsp.writeFile(
        path.join(testsDir, `pattern-${index}.test.ts`),
        `expect(${index}).toBe(${index});\n`,
        "utf8",
      );
    }
    initGitRepo(root);
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);

    await fsp.writeFile(path.join(docsDir, "guide.md"), "# Guide\n\nUpdated text.\n", "utf8");

    const stdout = await runCliCommand([
      "review",
      "--root",
      root,
      "--base",
      "HEAD",
      "--head",
      "WORKTREE",
      "--max-tests",
      "3",
    ]);

    expect(stdout).toContain("Candidate tests: 3 (high: 0, medium: 0, low: 3)");
    expect(stdout).toContain("No high- or medium-confidence test candidates found.");
    expect(stdout).toContain("Low-confidence pattern matches: 3 available as breadth hints in full JSON.");
    expect(stdout).not.toContain("- tests/pattern-1.test.ts");
  });

  it("review CLI treats --pretty as an explicit equivalent of the default summary", async () => {
    const root = await mkTmpDir("dg-review-pretty-");
    initGitRepo(root);
    await fsp.writeFile(path.join(root, "main.ts"), "export function value() { return 1; }\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);

    await fsp.writeFile(path.join(root, "main.ts"), "export function value() { return 2; }\n", "utf8");

    const summary = await runCliCommand(["review", "--root", root, "--base", "HEAD", "--head", "WORKTREE"]);
    const pretty = await runCliCommand(["review", "--root", root, "--base", "HEAD", "--head", "WORKTREE", "--pretty"]);

    expect(pretty).toBe(summary);
  });

  it("mcp serve help documents read-only agent tools", async () => {
    const stdout = await runCliCommand(["mcp", "serve", "--help"]);

    expect(stdout).toContain("orient");
    expect(stdout).toContain("packet_get");
    expect(stdout).toContain("search");
    expect(stdout).toContain("query_sqlite");
    expect(stdout).toContain("read-only");
  });
});
