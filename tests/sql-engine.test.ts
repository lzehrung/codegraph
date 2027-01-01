/** SQL as the Rust engine reads it, and what the older reader adds where the grammar of PostgreSQL ends. */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  findReferences,
  getApiSurface,
  goToDefinition,
  listSymbols,
  symbolId,
  type BuildOptions,
  type ProjectIndex,
} from "../src/index.js";
import { previewRename } from "../src/agent/rename-preview.js";
import type { GoToResult } from "../src/indexer/types.js";
import { analyzeImpact } from "../src/impact/analyzer.js";
import { locateChangedSymbols } from "./helpers/changed-symbols.js";
import * as extraction from "../src/languages/sql/extract-facts.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { PREFERS_RUST } from "./helpers/engine.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

const BUILD: BuildOptions = { cache: "off", threads: 2, useNativeWorkers: false, logLevel: "silent" };

type Files = Record<string, string>;
type Project = { root: string; index: ProjectIndex; files: Files };

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fsp.rm(root, { recursive: true, force: true });
});

async function project(files: Files): Promise<Project> {
  const entries = Object.entries(files).map(([file, contents]) => ({ path: file, contents }));
  const root = await createTempProjectRoot("cg-sql-engine-", entries);
  roots.push(root);
  return { root, index: await buildProjectIndex(root, BUILD), files };
}

const at = (root: string, file: string): string => normalizePath(path.join(root, file));

/** The place behind the `|` in `quote`, which stands in the file once. */
function place({ root, files }: Project, file: string, quote: string): { file: string; line: number; column: number } {
  const start = files[file]!.indexOf(quote.replace("|", ""));
  if (start < 0) throw new Error(`${file} has no ${quote}`);
  const before = files[file]!.slice(0, start + quote.indexOf("|")).split("\n");
  return { file: at(root, file), line: before.length, column: before.at(-1)!.length + 1 };
}

const shown = (root: string, found: GoToResult): string =>
  found.status === "ok"
    ? `${path.relative(root, found.definition.file).replaceAll("\\", "/")}:${found.definition.range.start.line} ${found.definition.localName}`
    : found.status;

async function definition(all: Project, file: string, quote: string): Promise<string> {
  const found = await goToDefinition(all.index, place(all, file, quote));
  return shown(all.root, found) + (found.status === "ok" && found.provenance?.confidence === "low" ? " likely" : "");
}

/** What a list of references says about itself, and its length with the declaration. */
async function coverage(all: Project, file: string, quote: string): Promise<string> {
  const uses = await findReferences(all.index, place(all, file, quote));
  return uses.status === "ok" ? `${uses.referenceCoverage.state} ${uses.references.length}` : uses.reason;
}

describe.runIf(PREFERS_RUST)("SQL in the Rust engine", () => {
  const MIGRATIONS = {
    "db/1_orders.sql": "create table orders (id int, total int);\ncreate view big as select id from orders;\n",
    "db/2_orders.sql": "alter table orders rename column total to amount;\nalter table orders rename to bills;\n",
    "db/10_orders.sql": 'select b."amount", id from bills b;\n',
  };

  it("knows which object had a name when a file ran", async () => {
    const all = await project(MIGRATIONS);
    const asked = [
      ["from |bills", "db/2_orders.sql:2 bills"],
      ['"|amount"', "db/2_orders.sql:1 amount"],
      [", |id", "db/1_orders.sql:1 id"],
      ["select |b.", "db/10_orders.sql:1 b"],
    ] as const;
    for (const [quote, found] of asked) expect(await definition(all, "db/10_orders.sql", quote), quote).toBe(found);
    const symbols = listSymbols(all.index, { file: at(all.root, "db/1_orders.sql") });
    expect(symbols.map(({ name, kind }) => [name, kind])).toEqual([
      ["orders", "table"],
      ["id", "column"],
      ["total", "column"],
      ["big", "view"],
    ]);
    const uses = await findReferences(all.index, place(all, "db/1_orders.sql", "table |orders"));
    if (uses.status !== "ok") throw new Error(uses.reason);
    // The view and both changes name the table, and the query names it as it is called at the end.
    expect(uses.references.map(({ file, range }) => `${path.basename(file)}:${range.start.line}`)).toEqual([
      "1_orders.sql:1",
      "1_orders.sql:2",
      "2_orders.sql:1",
      "2_orders.sql:2",
    ]);
    expect(uses.referenceCoverage.state).toBe("complete");
  });

  it("opens the migration where a dump of the schema repeats its table", async () => {
    const files = {
      "migrations/1_users.sql": "create table users (id int);\n",
      "migrations/2_users.sql": "alter table users add column mail text;\n",
      "schemas/dump.sql": "create table users (id int, mail text);\n",
      "queries/users.sql": "select u.mail from users u;\n",
    };
    const all = await project(files);
    expect(await definition(all, "queries/users.sql", "from |users")).toBe("migrations/1_users.sql:1 users likely");
    expect(await definition(all, "queries/users.sql", "u.|mail")).toBe("migrations/2_users.sql:1 mail likely");
    // The query can mean either of them, so no list says that it is complete.
    const lists = [
      ["migrations/1_users.sql", "table |users"],
      ["migrations/2_users.sql", "column |mail"],
      ["schemas/dump.sql", "table |users"],
      ["schemas/dump.sql", ", |mail"],
    ] as const;
    for (const [file, quote] of lists) {
      const uses = await findReferences(all.index, place(all, file, quote));
      expect(uses.status === "ok" && uses.referenceCoverage.state, `${file} ${quote}`).toBe("partial");
    }
    // Nothing says which of two dumps is right.
    const dumps = { "a/dump.sql": files["schemas/dump.sql"], "b/dump.sql": files["schemas/dump.sql"] };
    const unordered = await project({ ...dumps, "queries/users.sql": files["queries/users.sql"] });
    expect(await definition(unordered, "queries/users.sql", "from |users")).toBe("not_found");
  });

  it("gives another name only to what ends with its statement", async () => {
    const all = await project(MIGRATIONS);
    const rename = async (file: string, quote: string) => {
      const found = await goToDefinition(all.index, place(all, file, quote));
      if (found.status !== "ok") throw new Error(found.reason);
      const handle = symbolId(found.definition);
      return await previewRename({ root: all.root, handle, newName: "fresh", buildOptions: BUILD });
    };
    const alias = await rename("db/10_orders.sql", "select |b.");
    expect([alias.safe, alias.edits.length]).toEqual([true, 2]);
    // A database that has run the file still has the old name.
    const table = await rename("db/1_orders.sql", "from |orders");
    expect(table.safe).toBe(false);
    expect(table.unsafeSites.map(({ provenance }) => provenance.reason).join()).toContain("database");
  });

  it("lists an object with its schema, and finds it with and without", async () => {
    const all = await project({
      "1_a.sql": 'create schema shop;\ncreate table "shop"."Orders" (id int);\ncreate table shop.lines (id int);\n',
      "2_b.sql": 'set search_path to shop;\nselect id from "Orders";\nselect id from shop.LINES;\n',
    });
    const names = listSymbols(all.index, { file: at(all.root, "1_a.sql") }).map(({ name }) => name);
    expect(names).toEqual(["shop", "shop.Orders", "id", "shop.lines", "id"]);
    expect(await definition(all, "2_b.sql", "shop.|LINES")).toBe("1_a.sql:3 shop.lines");
    const lines = all.index.byFile.get(fileIdentityKey(at(all.root, "1_a.sql")))!.locals[3]!;
    const rename = await previewRename({
      root: all.root,
      handle: symbolId(lines),
      newName: "rows",
      buildOptions: BUILD,
    });
    expect(rename.edits.map(({ file, oldText }) => [file, oldText])).toEqual([
      ["1_a.sql", "lines"],
      ["2_b.sql", "LINES"],
    ]);
  });

  it("tells columns from variables, and counts neither to what a file gives to others", async () => {
    const all = await project({
      "1_a.sql": [
        "create schema app;",
        "create type app.state as enum ('new');",
        "create table app.a (id int, constraint k check (id > 0));",
        "create view app.v as select x.id as own from app.a x;",
        "create index i on app.a (id);",
        "create function app.f(p int) returns int language plpgsql as $$ declare n int; begin n := 1; return p; end $$;",
        "create trigger t after insert on app.a for each row execute function app.g();",
        "",
      ].join("\n"),
    });
    const kinds = listSymbols(all.index).map(({ name, kind }) => `${kind} ${name}`);
    const own = [
      "variable app",
      "type app.state",
      "table app.a",
      "column id",
      "constraint k",
      "column own",
      "view app.v",
    ];
    expect(kinds).toEqual([...own, "index i", "routine app.f", "routine t"]);
    for (const [quote, kind] of [
      ["return |p", "variable"],
      ["|n :=", "variable"],
      ["x.|id", "column"],
    ] as const) {
      const found = await goToDefinition(all.index, place(all, "1_a.sql", quote));
      expect(found.status === "ok" && found.definition.kind, quote).toBe(kind);
    }
    const [surface] = getApiSurface(all.index);
    expect(surface?.exports.map(({ name, kind }) => `${kind} ${name}`)).toEqual([
      "table app.a",
      "view app.v",
      "index i",
      "routine app.f",
      "routine t",
    ]);
  });

  it("lets every query of WITH RECURSIVE name every other one", async () => {
    const later = "orders as (select 2 as id) select a.id from a;\n";
    const states = {
      "with recursive": ["2_b.sql:1 orders", "complete", "complete"],
      with: ["1_a.sql:1 orders likely", "partial", "partial"],
    };
    // PostgreSQL finds the table without RECURSIVE, and SQLite the later query.
    for (const [word, [found, table, query]] of Object.entries(states)) {
      const all = await project({
        "1_a.sql": "create table orders (id int);\n",
        "2_b.sql": `${word} a as (select 1 as n from orders), ${later}`,
      });
      expect(await definition(all, "2_b.sql", "from |orders"), word).toBe(found);
      expect(await coverage(all, "1_a.sql", "table |orders"), word).toMatch(new RegExp(`^${table} `));
      expect(await coverage(all, "2_b.sql", ", |orders"), word).toBe(`${query} ${word === "with" ? 1 : 2}`);
    }
  });

  it("leaves a call open that several versions of a function fit", async () => {
    const versions = "create function f(a int, b int default 2) returns int language sql as $$ select 1 $$;\n";
    const text = versions + "create function f(a text) returns int language sql as $$ select 1 $$;\n";
    const calls = "select f(4);\nselect f(4, 5);\n";
    for (const files of [{ "1_f.sql": text + calls }, { "1_f.sql": text, "2_f.sql": calls }]) {
      const all = await project(files);
      const file = Object.keys(files).at(-1)!;
      expect(await definition(all, file, "|f(4);")).toBe("not_found");
      expect(await definition(all, file, "|f(4, 5)")).toBe("1_f.sql:1 f");
      expect(await coverage(all, "1_f.sql", "function |f(a int")).toBe("partial 2");
      expect(await coverage(all, "1_f.sql", "function |f(a text")).toBe("partial 1");
    }
  });

  it("finds the object around a changed line, and only the files that use it", async () => {
    const all = await project({
      "schema.sql": "create table users (\n  id int,\n  name text\n);\ncreate table orders (\n  id int\n);\n",
      "users.sql": "select name from users;\n",
      "orders.sql": "select id from orders;\n",
      "add.sql": "alter table users\n  add column mail text;\n",
    });
    const changed = async (file: string, line: number): Promise<[string[], string[]]> => {
      const hunks = [{ oldStart: line, newStart: line, lines: ["+new"] }];
      const symbols = await locateChangedSymbols(all.index, at(all.root, file), hunks);
      const change = { path: at(all.root, file), kind: "modified" as const, hunks };
      const impacted = await analyzeImpact(all.index, symbols, [change], { depth: 2 });
      return [symbols.map(({ name }) => name), impacted.map((item) => path.basename(item.file)).sort()];
    };
    expect(await changed("schema.sql", 3)).toEqual([["users"], ["add.sql", "schema.sql", "users.sql"]]);
    expect(await changed("schema.sql", 6)).toEqual([["orders"], ["orders.sql", "schema.sql"]]);
    expect((await changed("add.sql", 2))[0]).toEqual(["mail"]);
  });
});

describe.runIf(PREFERS_RUST)("SQL that the grammar of PostgreSQL cannot read", () => {
  /** T-SQL has names in brackets, `IDENTITY(1,1)`, and procedures without quotes around their body. */
  const SERVER = {
    "tables.sql":
      "CREATE TABLE [dbo].[Orders] (\n  [Id] INT IDENTITY(1,1) NOT NULL\n);\nGO\n" +
      "CREATE TABLE [dbo].[Lines] (\n  [Id] INT IDENTITY(1,1) NOT NULL\n);\nGO\n",
    "close.sql":
      "CREATE PROCEDURE dbo.CloseOrder @id INT AS\nBEGIN\n  UPDATE [dbo].[Orders] SET [Open] = 0;\nEND\nGO\n",
    "report.sql": "call CloseOrder(7);\nselect total as close_order from orders;\n",
  };

  it("finds likely definitions there, also from a file that it can read", async () => {
    const all = await project(SERVER);
    expect(listSymbols(all.index, { file: at(all.root, "tables.sql") }).map(({ name, kind }) => [name, kind])).toEqual([
      ["[dbo].[Orders]", "table"],
      ["[dbo].[Lines]", "table"],
    ]);
    expect(await definition(all, "close.sql", "[|Orders]")).toBe("tables.sql:1 [dbo].[Orders] likely");
    expect(await definition(all, "report.sql", "call |CloseOrder")).toBe("close.sql:1 dbo.CloseOrder likely");
    expect(await definition(all, "report.sql", "as |close_order")).toBe("report.sql:2 close_order");
    expect(await definition(all, "report.sql", "select |total")).toBe("not_found");
  });

  it("lists an object once, however each reader writes its name", async () => {
    const files = {
      "1_a.sql": "CREATE TABLE `Album` (`Id` INT NOT NULL AUTO_INCREMENT, `Title` VARCHAR(160)) ENGINE=InnoDB;\n",
    };
    const all = await project(files);
    const tables = listSymbols(all.index).filter(({ kind }) => kind === "table");
    expect(tables.map(({ name }) => name.replaceAll("`", ""))).toEqual(["Album"]);
  });

  it("never calls a list of such an object complete or its rename safe", async () => {
    const all = await project(SERVER);
    const close = all.index.byFile.get(fileIdentityKey(at(all.root, "close.sql")))!.locals[0]!;
    for (const request of [{ def: close }, { def: { ...close } }, place(all, "report.sql", "call |CloseOrder")]) {
      const uses = await findReferences(all.index, request);
      if (uses.status !== "ok") throw new Error(uses.reason);
      const files = uses.references.map(({ file, range }) => `${path.basename(file)}:${range.start.line}`);
      expect(files).toEqual(["close.sql:1", "report.sql:1"]);
      expect(uses.referenceCoverage).toMatchObject({ state: "partial", affectedFiles: [close.file] });
      expect(uses.referenceCoverage.reasons).toContain("parse_error");
      expect(uses.provenance?.confidence).toBe("low");
    }
    const handle = symbolId(close);
    const rename = await previewRename({ root: all.root, handle, newName: "Shut", buildOptions: BUILD });
    expect(rename.safe).toBe(false);
  });

  it("takes the table of the nearest folder", async () => {
    const table = "CREATE TABLE `memo` (`id` INT NOT NULL);\n";
    const all = await project({
      "mysql/1_a.sql": table,
      "mysql/more/2_b.sql": "ALTER TABLE `memo` MODIFY COLUMN `id` BIGINT;\n",
      "other/1_a.sql": table,
    });
    const [file, quote] = ["mysql/more/2_b.sql", "`|memo"];
    const found = await goToDefinition(all.index, place(all, file, quote));
    expect(found.status === "ok" && found.definition.file).toBe(normalizePath(at(all.root, "mysql/1_a.sql")));
    const edges = all.index.graph.edges.filter(({ from }) => from === normalizePath(at(all.root, file)));
    expect(edges.map(({ to }) => to)).toEqual([{ type: "file", path: normalizePath(at(all.root, "mysql/1_a.sql")) }]);
  });

  it("leaves everything open that MySQL renames", async () => {
    const all = await project({
      "1_a.sql": "create table orders (id int, total int);\ncreate table old (id int);\n",
      "2_b.sql": "RENAME TABLE orders TO bills, `old` TO older;\n",
      "3_c.sql": "select total from bills;\n",
    });
    expect(await definition(all, "2_b.sql", "TABLE |orders")).toBe("1_a.sql:1 orders likely");
    expect(await definition(all, "2_b.sql", "`|old`")).toBe("1_a.sql:2 old likely");
    expect(await definition(all, "3_c.sql", "from |bills")).toBe("not_found");
    for (const quote of ["table |orders", "|total", "table |old"]) {
      expect(await coverage(all, "1_a.sql", quote), quote).toMatch(/^partial/);
    }
  });

  it("edits no word of a statement that it cannot read", async () => {
    const hint = "select `total` from `orders` force index (`total_idx`);\n";
    const all = await project({
      "1_a.sql": "create table orders (id int, total int);\ncreate index total_idx on orders (total);\n",
      "2_b.sql": hint,
      "3_c.sql": "select totals.total from (select total from orders) totals;\n",
      "4_d.sql": "select a.total from (select total from orders) a;\n",
      "5_e.sql": "select a.total from orders a force index (total_idx);\n",
    });
    expect(await definition(all, "2_b.sql", "|index")).toBe("not_found");
    const named = (file: string) => listSymbols(all.index, { file: at(all.root, file) });
    expect(named("2_b.sql")).toEqual([]);
    for (const [file, quote, safe] of [
      ["3_c.sql", "orders) |totals", true],
      ["4_d.sql", "orders) |a", false],
    ] as const) {
      const found = await goToDefinition(all.index, place(all, file, quote));
      if (found.status !== "ok") throw new Error(found.reason);
      const handle = symbolId(found.definition);
      const rename = await previewRename({ root: all.root, handle, newName: "fresh", buildOptions: BUILD });
      expect(rename.safe, quote).toBe(safe);
      const messages = rename.unsafeSites.map(({ provenance }) => provenance.reason).join(" ");
      if (!safe) expect(messages).toContain("cannot read");
    }
  });

  it("keeps what the engine has found in the same statement, and its certain answers", async () => {
    const all = await project({
      "1_a.sql": "create table users (id int);\ncreate table orders (id int) engine=InnoDB;\n",
      "2_b.sql": "select id from users;\n",
    });
    const names = listSymbols(all.index, { file: at(all.root, "1_a.sql") }).map(({ name }) => name);
    expect(names.filter((name) => name === "orders")).toHaveLength(1);
    expect(await definition(all, "2_b.sql", "from |users")).toBe("1_a.sql:1 users");
  });

  it("is never asked about a project in which every file parses", async () => {
    const facts = vi.spyOn(extraction, "extractSqlFactsFromSource");
    const all = await project({ "1_a.sql": "create table a (id int);\n", "2_b.sql": "select lost, id from a;\n" });
    expect(await definition(all, "2_b.sql", "select |lost")).toBe("not_found");
    expect(await definition(all, "2_b.sql", ", |id")).toBe("1_a.sql:1 id");
    expect(facts).not.toHaveBeenCalled();
  });

  it("stays equal to a fresh build after edits, in memory, on disk and reopened", async () => {
    for (const cache of ["memory", "disk"] as const) {
      const all = await project(SERVER);
      const options = { ...BUILD, cache };
      const read = async (index: ProjectIndex): Promise<unknown> => [
        [...index.byFile.values()].map(({ file, locals }) => [file, locals.map(({ localName }) => localName)]),
        await definition({ ...all, index }, "report.sql", "call |CloseOrder"),
      ];
      await buildProjectIndexIncremental(all.root, options);
      const steps: [string, string | null][] = [
        ["close.sql", "CREATE PROCEDURE dbo.CloseOrder @id INT AS\nBEGIN\n  SELECT 1;\nEND\nGO\n"],
        ["close.sql", "select 1;\n"],
        ["close.sql", SERVER["close.sql"]],
        ["tables.sql", "CREATE TABLE [dbo].[Orders] (\n  [Key] INT IDENTITY(1,1) NOT NULL\n);\nGO\n"],
        ["tables.sql", "create table orders (total int);\n"],
        ["tables.sql", null],
        ["tables.sql", SERVER["tables.sql"]],
      ];
      for (const [file, contents] of steps) {
        if (contents === null) await fsp.rm(at(all.root, file));
        else await fsp.writeFile(at(all.root, file), contents);
        const warm = await read(await buildProjectIndexIncremental(all.root, options));
        const reopened = await read(await buildProjectIndexIncremental(all.root, { ...options }));
        const cold = await read(await buildProjectIndex(all.root, BUILD));
        expect(warm, `${cache} ${file}`).toEqual(cold);
        expect(reopened, `${cache} ${file}`).toEqual(cold);
      }
    }
  });
});
