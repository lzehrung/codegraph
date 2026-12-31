import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sourceLineCount(relativePath: string): number {
  const source = fs.readFileSync(path.join(repoRoot, relativePath), "utf8").trimEnd();
  return source.split(/\r?\n/).length;
}

type CycleReport = {
  files: string[];
};

function removeNodeSqliteExperimentalWarning(stderr: string): string {
  return stderr
    .replace(
      /\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\r?\n/g,
      "",
    )
    .replace(/\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n/g, "");
}

describe("source module structure", () => {
  test("keeps shared utility concerns in focused modules", () => {
    const expectedModules = [
      "src/util/ast.ts",
      "src/util/comments.ts",
      "src/util/git.ts",
      "src/util/paths.ts",
      "src/util/project-files.ts",
      "src/util/resolution.ts",
      "src/util/resolution-candidates.ts",
      "src/util/specifiers.ts",
      "src/util/workspace.ts",
      "src/util/package-info.ts",
    ];

    for (const relativePath of expectedModules) {
      expect(fs.existsSync(path.join(repoRoot, relativePath)), relativePath).toBeTruthy();
    }
    expect(sourceLineCount("src/util.ts")).toBeLessThanOrEqual(80);
    expect(fs.readFileSync(path.join(repoRoot, "src/util/workspace.ts"), "utf8")).not.toContain("./resolution.js");
    expect(fs.readFileSync(path.join(repoRoot, "src/util/resolution-candidates.ts"), "utf8")).not.toContain(
      "./workspace.js",
    );
  });

  test("keeps the native crate split by runtime concern", () => {
    const expectedModules = [
      "packages/codegraph-native/src/languages.rs",
      "packages/codegraph-native/src/parser_pool.rs",
      "packages/codegraph-native/src/projection.rs",
      "packages/codegraph-native/src/query.rs",
      "packages/codegraph-native/src/types.rs",
    ];

    for (const relativePath of expectedModules) {
      expect(fs.existsSync(path.join(repoRoot, relativePath)), relativePath).toBeTruthy();
    }
    expect(sourceLineCount("packages/codegraph-native/src/lib.rs")).toBeLessThanOrEqual(280);
  });

  test("keeps standalone CLI commands in command modules", () => {
    const expectedModules = [
      "src/cli/chunk.ts",
      "src/cli/artifact.ts",
      "src/cli/doctor.ts",
      "src/cli/explain.ts",
      "src/cli/graph-delta.ts",
      "src/cli/help.ts",
      "src/cli/mcp.ts",
      "src/cli/search.ts",
      "src/cli/server.ts",
      "src/cli/skill.ts",
      "src/cli/sql.ts",
    ];

    for (const relativePath of expectedModules) {
      expect(fs.existsSync(path.join(repoRoot, relativePath)), relativePath).toBeTruthy();
    }
    expect(sourceLineCount("src/cli.ts")).toBeLessThanOrEqual(2400);
  });

  test("keeps TypeScript source modules free of dependency cycles", () => {
    const result = spawnSync(
      process.execPath,
      ["./dist/cli.js", "cycles", "--root", ".", "./src", "--sort", "priority", "--json"],
      // The older mode prints which languages it no longer changes.
      { windowsHide: true, cwd: repoRoot, encoding: "utf8", env: { ...process.env, CODEGRAPH_ENGINE: "" } },
    );

    expect(result.status).toBe(0);
    expect(removeNodeSqliteExperimentalWarning(result.stderr)).toBe("");
    const cycles = JSON.parse(result.stdout) as CycleReport[];
    expect(cycles).toEqual([]);
  });

  test("tells comment nodes apart only through isCommentNode", () => {
    // The grammars name their comment nodes differently; a direct comparison with one name skips the others.
    const allowed = ["src/util/ast.ts", "src/languages/definitions/", "src/duplicates/unit-chunk-queries.ts"];
    const comparison = /["'`](?:line_comment|block_comment|multiline_comment)["'`]/;
    const direct = fs
      .readdirSync(path.join(repoRoot, "src"), { recursive: true, encoding: "utf8" })
      .map((file) => `src/${file.replaceAll("\\", "/")}`)
      .filter((file) => file.endsWith(".ts") && !allowed.some((entry) => file.startsWith(entry)))
      .filter((file) => comparison.test(fs.readFileSync(path.join(repoRoot, file), "utf8")));
    expect(direct, "compare a node type with isCommentNode from src/util/ast.ts, not a comment node name").toEqual([]);
  });
});
