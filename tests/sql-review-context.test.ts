import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildReviewReport } from "../src/index.js";
import { collectSqlReviewContext } from "../src/languages/sql/index.js";
import { mkTmpDir } from "./helpers/filesystem.js";

async function rmTmpDir(root: string): Promise<void> {
  await fs.rm(root, { recursive: true, force: true });
}

async function writeFile(filePath: string, contents: string): Promise<string> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, contents, "utf8");
  return filePath;
}

describe("SQL review context", () => {
  it("surfaces SQL candidates for changed code SQL literals", async () => {
    const root = await mkTmpDir("cg-sql-review-");
    try {
      const schema = await writeFile(path.join(root, "db", "schema.sql"), "CREATE TABLE users (id integer);\n");
      const repo = await writeFile(
        path.join(root, "src", "userRepo.ts"),
        "export const query = `SELECT id FROM users WHERE id = ?`;\n",
      );

      const report = await buildReviewReport(root, { files: [repo] });

      expect(report.sqlContext?.entries).toEqual([
        expect.objectContaining({
          reason: "changed_sql_literal",
          objectName: "users",
          fact: expect.objectContaining({ filePath: schema.replace(/\\/g, "/"), kind: "defines_table" }),
        }),
      ]);
    } finally {
      await rmTmpDir(root);
    }
  });

  it("bridges SQL literals but ignores SQL-shaped source comments", async () => {
    const root = await mkTmpDir("cg-sql-review-");
    try {
      const schema = await writeFile(path.join(root, "db", "schema.sql"), "CREATE TABLE users (id integer);\n");
      const code = await writeFile(
        path.join(root, "src", "userRepo.ts"),
        ["// SELECT id FROM users;", "const users = 1;"].join("\n"),
      );

      const commentContext = await collectSqlReviewContext(root, { changedFiles: [code] });

      expect(commentContext).toBeUndefined();

      await fs.writeFile(code, 'export const query = "SELECT id FROM users";\n', "utf8");
      const literalContext = await collectSqlReviewContext(root, { changedFiles: [code] });

      expect(literalContext?.entries).toEqual([
        expect.objectContaining({
          reason: "changed_sql_literal",
          objectName: "users",
          fact: expect.objectContaining({ filePath: schema.replace(/\\/g, "/"), kind: "defines_table" }),
        }),
      ]);
    } finally {
      await rmTmpDir(root);
    }
  });

  it("includes changed SQL files without creating source dependency impact", async () => {
    const root = await mkTmpDir("cg-sql-review-");
    try {
      const migration = await writeFile(
        path.join(root, "db", "migrations", "20190101000000_legacy.sql"),
        "CREATE TABLE legacy_users (id integer);\n",
      );
      await writeFile(path.join(root, "src", "app.ts"), "export const ok = true;\n");

      const report = await buildReviewReport(root, { files: [migration] });

      expect(report.graphDelta).toEqual([]);
      expect(report.sqlContext?.entries).toEqual([
        expect.objectContaining({
          reason: "changed_sql_file",
          objectName: "legacy_users",
          fact: expect.objectContaining({ role: "migration" }),
        }),
      ]);
    } finally {
      await rmTmpDir(root);
    }
  });

  it("keeps seed SQL visible only when the seed file changes", async () => {
    const root = await mkTmpDir("cg-sql-review-");
    try {
      const seed = await writeFile(path.join(root, "db", "seeds", "users.sql"), "INSERT INTO users (id) VALUES (1);\n");
      const code = await writeFile(path.join(root, "src", "app.ts"), "export const ok = true;\n");

      const seedReport = await buildReviewReport(root, { files: [seed] });
      const codeReport = await buildReviewReport(root, { files: [code] });

      expect(seedReport.sqlContext?.entries).toEqual([
        expect.objectContaining({
          reason: "changed_sql_file",
          objectName: "users",
          fact: expect.objectContaining({ role: "seed", kind: "writes_to" }),
        }),
      ]);
      expect(codeReport.sqlContext?.entries ?? []).toEqual([]);
    } finally {
      await rmTmpDir(root);
    }
  });

  it("does not surface stale SQL for unrelated code-only reviews", async () => {
    const root = await mkTmpDir("cg-sql-review-");
    try {
      await writeFile(
        path.join(root, "db", "migrations", "20190101000000_legacy.sql"),
        "CREATE TABLE legacy_users (id integer);\n",
      );
      const code = await writeFile(path.join(root, "src", "app.ts"), "export const count = 1;\n");

      const report = await buildReviewReport(root, { files: [code] });

      expect(report.sqlContext?.entries ?? []).toEqual([]);
      expect(report.graphDelta).toEqual([]);
    } finally {
      await rmTmpDir(root);
    }
  });

  it("skips the SQL corpus when changed code has no SQL-like text", async () => {
    const root = await mkTmpDir("cg-sql-review-");
    try {
      await writeFile(path.join(root, "db", "schema.sql"), "CREATE TABLE users (id integer);\n");
      const code = await writeFile(path.join(root, "src", "app.ts"), "export const count = 1;\n");
      const originalReadFile = fs.readFile.bind(fs);
      const readSpy = vi.spyOn(fs, "readFile").mockImplementation(originalReadFile);

      const context = await collectSqlReviewContext(root, { changedFiles: [code] });

      expect(context).toBeUndefined();
      expect(readSpy.mock.calls.some((call) => String(call[0]).endsWith(".sql"))).toBe(false);
    } finally {
      vi.restoreAllMocks();
      await rmTmpDir(root);
    }
  });

  it("does not treat ES module imports as SQL literal hints", async () => {
    const root = await mkTmpDir("cg-sql-review-");
    try {
      await writeFile(path.join(root, "db", "schema.sql"), "CREATE TABLE users (id integer);\n");
      const code = await writeFile(path.join(root, "src", "app.ts"), 'import users from "./users";\n');
      const originalReadFile = fs.readFile.bind(fs);
      const readSpy = vi.spyOn(fs, "readFile").mockImplementation(originalReadFile);

      const context = await collectSqlReviewContext(root, { changedFiles: [code] });

      expect(context).toBeUndefined();
      expect(readSpy.mock.calls.some((call) => String(call[0]).endsWith(".sql"))).toBe(false);
    } finally {
      vi.restoreAllMocks();
      await rmTmpDir(root);
    }
  });

  it("does not treat a bare with token as a SQL literal hint", async () => {
    const root = await mkTmpDir("cg-sql-review-");
    try {
      await writeFile(path.join(root, "db", "schema.sql"), "CREATE TABLE users (id integer);\n");
      const code = await writeFile(path.join(root, "src", "app.ts"), 'export const label = "created with care";\n');
      const originalReadFile = fs.readFile.bind(fs);
      const readSpy = vi.spyOn(fs, "readFile").mockImplementation(originalReadFile);

      const context = await collectSqlReviewContext(root, { changedFiles: [code] });

      expect(context).toBeUndefined();
      expect(readSpy.mock.calls.some((call) => String(call[0]).endsWith(".sql"))).toBe(false);
    } finally {
      vi.restoreAllMocks();
      await rmTmpDir(root);
    }
  });

  it("does not treat a bare update phrase as a SQL literal hint", async () => {
    const root = await mkTmpDir("cg-sql-review-");
    try {
      await writeFile(path.join(root, "db", "schema.sql"), "CREATE TABLE users (id integer);\n");
      const code = await writeFile(path.join(root, "src", "app.ts"), 'export const label = "update x";\n');
      const originalReadFile = fs.readFile.bind(fs);
      const readSpy = vi.spyOn(fs, "readFile").mockImplementation(originalReadFile);

      const context = await collectSqlReviewContext(root, { changedFiles: [code] });

      expect(context).toBeUndefined();
      expect(readSpy.mock.calls.some((call) => String(call[0]).endsWith(".sql"))).toBe(false);
    } finally {
      vi.restoreAllMocks();
      await rmTmpDir(root);
    }
  });

  it("does not treat a bare select identifier as a SQL literal hint", async () => {
    const root = await mkTmpDir("cg-sql-review-");
    try {
      await writeFile(path.join(root, "db", "schema.sql"), "CREATE TABLE users (id integer);\n");
      const code = await writeFile(
        path.join(root, "src", "app.ts"),
        "export function select(value: string) { return value; }\n",
      );
      const originalReadFile = fs.readFile.bind(fs);
      const readSpy = vi.spyOn(fs, "readFile").mockImplementation(originalReadFile);

      const context = await collectSqlReviewContext(root, { changedFiles: [code] });

      expect(context).toBeUndefined();
      expect(readSpy.mock.calls.some((call) => String(call[0]).endsWith(".sql"))).toBe(false);
    } finally {
      vi.restoreAllMocks();
      await rmTmpDir(root);
    }
  });

  it("uses provided project files when matching code SQL literals", async () => {
    const root = await mkTmpDir("cg-sql-review-");
    try {
      await writeFile(path.join(root, "db", "schema.sql"), "CREATE TABLE users (id integer);\n");
      const code = await writeFile(
        path.join(root, "src", "userRepo.ts"),
        "export const query = `SELECT * FROM users`;\n",
      );
      const options = { changedFiles: [code], projectFiles: [] as string[] };

      const context = await collectSqlReviewContext(root, options);

      expect(context).toBeUndefined();
    } finally {
      await rmTmpDir(root);
    }
  });

  it("keeps full SQL discovery for sparse reviews that include a changed SQL file", async () => {
    const root = await mkTmpDir("cg-sql-review-");
    try {
      const schema = await writeFile(path.join(root, "db", "schema.sql"), "CREATE TABLE users (id integer);\n");
      const migration = await writeFile(
        path.join(root, "db", "migrations", "20260513000000_orders.sql"),
        ["CREATE TABLE orders (id integer);", ""].join("\n"),
      );
      const code = await writeFile(
        path.join(root, "src", "userRepo.ts"),
        "export const query = `SELECT * FROM users`;\n",
      );

      const report = await buildReviewReport(root, { files: [code, migration] });

      expect(report.sqlContext?.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            reason: "changed_sql_literal",
            objectName: "users",
            fact: expect.objectContaining({ filePath: schema.replace(/\\/g, "/"), kind: "defines_table" }),
          }),
          expect.objectContaining({
            reason: "changed_sql_file",
            objectName: "orders",
            fact: expect.objectContaining({ filePath: migration.replace(/\\/g, "/"), kind: "defines_table" }),
          }),
        ]),
      );
    } finally {
      await rmTmpDir(root);
    }
  });

  it("bounds concurrent SQL fact reads when matching changed code literals", async () => {
    const root = await mkTmpDir("cg-sql-review-");
    try {
      for (let index = 0; index < 40; index += 1) {
        await writeFile(path.join(root, "db", `schema_${index}.sql`), `CREATE TABLE table_${index} (id integer);\n`);
      }
      const code = await writeFile(
        path.join(root, "src", "repo.ts"),
        "export const query = `SELECT * FROM table_1`;\n",
      );
      const originalReadFile = fs.readFile.bind(fs);
      let activeSqlReads = 0;
      let maxActiveSqlReads = 0;
      const readSpy = vi.spyOn(fs, "readFile").mockImplementation(async (filePath, options) => {
        const isSqlRead = String(filePath).endsWith(".sql");
        if (isSqlRead) {
          activeSqlReads += 1;
          maxActiveSqlReads = Math.max(maxActiveSqlReads, activeSqlReads);
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        try {
          return await originalReadFile(filePath, options);
        } finally {
          if (isSqlRead) activeSqlReads -= 1;
        }
      });

      const context = await collectSqlReviewContext(root, { changedFiles: [code] });

      expect(readSpy).toHaveBeenCalled();
      expect(context?.entries).toContainEqual(
        expect.objectContaining({
          reason: "changed_sql_literal",
          objectName: "table_1",
        }),
      );
      expect(maxActiveSqlReads).toBeLessThanOrEqual(32);
    } finally {
      vi.restoreAllMocks();
      await rmTmpDir(root);
    }
  });

  it("bridges real SQL literal forms the detector previously missed", async () => {
    const root = await mkTmpDir("cg-sql-review-");
    try {
      const schema = await writeFile(
        path.join(root, "db", "schema.sql"),
        ["CREATE TABLE users (id integer);", "CREATE TABLE #temp (id integer);"].join("\n"),
      );
      const wideSelectList = Array.from(
        { length: 80 },
        (_, index) => `CASE WHEN ${index} = ${index} THEN c${index} ELSE c${index} END AS c${index}`,
      ).join(", ");
      expect(wideSelectList.length).toBeGreaterThan(1000);

      const longSelectCode = await writeFile(
        path.join(root, "src", "longSelectRepo.ts"),
        `export const query = \`SELECT ${wideSelectList} FROM users\`;\n`,
      );
      const recursiveCode = await writeFile(
        path.join(root, "src", "recursiveRepo.ts"),
        "export const query = `WITH RECURSIVE tree AS (SELECT id FROM users) SELECT * FROM tree`;\n",
      );
      const hintedWithCode = await writeFile(
        path.join(root, "src", "hintedWithRepo.ts"),
        "export const query = `WITH /*hint*/ tree AS (SELECT id FROM users) SELECT * FROM tree`;\n",
      );
      const tempCode = await writeFile(
        path.join(root, "src", "tempRepo.ts"),
        "export const query = `SELECT id FROM #temp`;\n",
      );
      const commentCode = await writeFile(
        path.join(root, "src", "commentRepo.ts"),
        [
          "// WITH RECURSIVE tree AS (SELECT id FROM users)",
          "// WITH /*hint*/ tree AS (SELECT id FROM users)",
          "// SELECT id FROM #temp",
          `// SELECT ${wideSelectList} FROM users`,
          "const users = 1;",
        ].join("\n"),
      );
      const ordinaryIdentifierCode = await writeFile(
        path.join(root, "src", "ordinaryRepo.ts"),
        [
          "export function created() { return 'with care'; }",
          "export const select = 1;",
          "export function updateStatus() { return 'update only'; }",
        ].join("\n"),
      );

      const longSelectContext = await collectSqlReviewContext(root, { changedFiles: [longSelectCode] });
      expect(longSelectContext?.entries).toEqual([
        expect.objectContaining({
          reason: "changed_sql_literal",
          objectName: "users",
          fact: expect.objectContaining({ filePath: schema.replace(/\\/g, "/"), kind: "defines_table" }),
        }),
      ]);

      const recursiveContext = await collectSqlReviewContext(root, { changedFiles: [recursiveCode] });
      expect(recursiveContext?.entries).toEqual([
        expect.objectContaining({
          reason: "changed_sql_literal",
          objectName: "users",
          fact: expect.objectContaining({ filePath: schema.replace(/\\/g, "/"), kind: "defines_table" }),
        }),
      ]);

      const hintedWithContext = await collectSqlReviewContext(root, { changedFiles: [hintedWithCode] });
      expect(hintedWithContext?.entries).toEqual([
        expect.objectContaining({
          reason: "changed_sql_literal",
          objectName: "users",
          fact: expect.objectContaining({ filePath: schema.replace(/\\/g, "/"), kind: "defines_table" }),
        }),
      ]);

      const tempContext = await collectSqlReviewContext(root, { changedFiles: [tempCode] });
      expect(tempContext?.entries).toEqual([
        expect.objectContaining({
          reason: "changed_sql_literal",
          objectName: "#temp",
          fact: expect.objectContaining({ filePath: schema.replace(/\\/g, "/"), kind: "defines_table" }),
        }),
      ]);

      const commentContext = await collectSqlReviewContext(root, { changedFiles: [commentCode] });
      expect(commentContext).toBeUndefined();

      const ordinaryContext = await collectSqlReviewContext(root, { changedFiles: [ordinaryIdentifierCode] });
      expect(ordinaryContext).toBeUndefined();
    } finally {
      await rmTmpDir(root);
    }
  });

  it("surfaces SQL candidates for changed code update literals", async () => {
    const root = await mkTmpDir("cg-sql-review-");
    try {
      const schema = await writeFile(path.join(root, "db", "schema.sql"), "CREATE TABLE users (id integer);\n");
      const code = await writeFile(
        path.join(root, "src", "userRepo.ts"),
        "export const query = `UPDATE users SET id = ? WHERE id = ?`;\n",
      );

      const context = await collectSqlReviewContext(root, { changedFiles: [code] });

      expect(context?.entries).toEqual([
        expect.objectContaining({
          reason: "changed_sql_literal",
          objectName: "users",
          fact: expect.objectContaining({ filePath: schema.replace(/\\/g, "/"), kind: "defines_table" }),
        }),
      ]);
    } finally {
      await rmTmpDir(root);
    }
  });
});

describe("SQL review context across SQL file extensions", () => {
  // `.ddl`, `.pgsql`, and `.mysql` are built-in SQL extensions and `.psql` is a `languages.extensions` mapping.
  // `.sql` is the control.
  const extensionCases: ReadonlyArray<{ ext: string; languageExtensions?: Record<string, string> }> = [
    { ext: ".sql" },
    { ext: ".ddl" },
    { ext: ".pgsql" },
    { ext: ".mysql" },
    { ext: ".psql", languageExtensions: { ".psql": "sql" } },
  ];

  describe.each(extensionCases)("$ext", ({ ext, languageExtensions }) => {
    const mapping = languageExtensions ? { languageExtensions } : {};

    it("lists the statements of a changed SQL file", async () => {
      const root = await mkTmpDir("cg-sql-review-ext-");
      try {
        const schema = await writeFile(path.join(root, "db", `schema${ext}`), "CREATE TABLE users (id integer);\n");
        await writeFile(path.join(root, "src", "app.ts"), "export const ok = true;\n");

        const report = await buildReviewReport(root, { files: [schema], ...mapping });

        expect(report.sqlContext?.entries).toEqual([
          expect.objectContaining({
            reason: "changed_sql_file",
            objectName: "users",
            fact: expect.objectContaining({ filePath: schema.replace(/\\/g, "/"), kind: "defines_table" }),
          }),
        ]);
      } finally {
        await rmTmpDir(root);
      }
    });

    it("bridges a changed SQL literal in code to the schema of that extension", async () => {
      const root = await mkTmpDir("cg-sql-review-ext-");
      try {
        const schema = await writeFile(path.join(root, "db", `schema${ext}`), "CREATE TABLE users (id integer);\n");
        const repo = await writeFile(
          path.join(root, "src", "userRepo.ts"),
          "export const query = `SELECT id FROM users WHERE id = ?`;\n",
        );
        const expected = [
          expect.objectContaining({
            reason: "changed_sql_literal",
            objectName: "users",
            fact: expect.objectContaining({ filePath: schema.replace(/\\/g, "/"), kind: "defines_table" }),
          }),
        ];

        // The report reuses the indexed files, and the library call discovers the project itself.
        const report = await buildReviewReport(root, { files: [repo], ...mapping });
        const context = await collectSqlReviewContext(root, { changedFiles: [repo], ...mapping });

        expect(report.sqlContext?.entries).toEqual(expected);
        expect(context?.entries).toEqual(expected);
      } finally {
        await rmTmpDir(root);
      }
    });
  });

  it("does not read a changed file as SQL when its extension is not mapped", async () => {
    const root = await mkTmpDir("cg-sql-review-ext-");
    try {
      const schema = await writeFile(path.join(root, "db", "schema.psql"), "CREATE TABLE users (id integer);\n");

      const context = await collectSqlReviewContext(root, { changedFiles: [schema] });

      expect(context).toBeUndefined();
    } finally {
      await rmTmpDir(root);
    }
  });
});
