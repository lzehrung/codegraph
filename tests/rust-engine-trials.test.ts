/**
 * Languages whose rules in the Rust engine are not finished yet. Nobody gets them without a switch, and with it they leave
 * the answers of other languages alone.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildProjectIndex,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  listSymbols,
  symbolId,
  type BuildOptions,
  type ProjectIndex,
} from "../src/index.js";
import { previewRename } from "../src/agent/rename-preview.js";
import { workspaceSymbols } from "../src/agent/workspace-symbols.js";
import { analyzeImpact } from "../src/impact/analyzer.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { locateChangedSymbols } from "./helpers/changed-symbols.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

const BUILD: BuildOptions = { cache: "off", threads: 2, useNativeWorkers: false, logLevel: "silent" };
const FILES = {
  "theme.scss": "$ink_color: 1 !default;\n.card {\n  color: $ink-color;\n}\n",
  "theme.css": ".card { color: red; }\n",
  "theme.less": ".card { color: blue; }\n",
  "app.go": "package main\n\nfunc size() int { return 1 }\n\nfunc main() { size() }\n",
  "box.rb": "class Box\n  def size = 1\n  def twice = size * 2\nend\n",
  "use.rb": 'require_relative "box"\nputs Box.new.size\n',
  "kit.h": "namespace kit { int size(); }\n",
  "kit.cpp": '#include "kit.h"\nint kit::size() { return 1; }\nint main() { return kit::size(); }\n',
  "row.h": "int width(void);\n",
  "row.c":
    '#include "row.h"\nint width(void) { return 1; }\nint twice(void) { return width() * 2; }\nint wide(int by) { return by; }\n',
  "main.tf":
    'variable "region" {}\nlocals {\n  region = var.region\n}\nmodule "net" {\n  source = "./net"\n  region = local.region\n}\n' +
    'output "id" {\n  value = module.net.id\n}\n',
  "net/main.tf": 'variable "region" {}\nresource "box_net" "main" {\n  region = var.region\n}\n',
  "net/outputs.tf": 'output "id" {\n  value = box_net.main.id\n}\n',
  "db/1_orders.sql": "create table orders (id int, total int);\ncreate view big as select id from orders;\n",
  "db/2_orders.sql": "alter table orders rename column total to amount;\nalter table orders rename to bills;\n",
  "db/10_orders.sql": 'select b."amount", id from bills b;\n',
};

let root = "";

beforeEach(async () => {
  root = await createTempProjectRoot(
    "cg-rust-trials-",
    Object.entries(FILES).map(([file, contents]) => ({ path: file, contents })),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** The index of the project with some of the families on trial. */
async function build(trials: string, opts: BuildOptions = {}, engine = "rust"): Promise<ProjectIndex> {
  vi.stubEnv("CODEGRAPH_ENGINE", engine);
  for (const name of ["CPP", "RUBY", "TERRAFORM", "SQL", "SCSS"])
    vi.stubEnv(`CODEGRAPH_RUST_${name}`, trials.includes(name) ? "1" : "");
  return await buildProjectIndex(root, { ...BUILD, ...opts });
}

const at = (file: string): string => normalizePath(path.join(root, file));
const enginesOf = ({ buildReport }: ProjectIndex): Record<string, string> =>
  Object.fromEntries(
    Object.entries(buildReport?.engine?.families ?? {}).map(([family, { engine }]) => [family, engine]),
  );
const namesIn = (index: ProjectIndex, file: string): string[] =>
  listSymbols(index, { file: at(file) }).map(({ name }) => name);

/** The file and line that a name leads to. */
async function targetOf(index: ProjectIndex, file: string, line: number, name: string): Promise<string> {
  const text = await fsp.readFile(at(file), "utf8");
  const column = text.split("\n")[line - 1]!.lastIndexOf(name) + 1;
  const found = await goToDefinition(index, { file: at(file), line, column });
  if (found.status !== "ok") return found.status;
  return `${normalizePath(path.relative(root, found.definition.file))}:${found.definition.range.start.line}`;
}

describe("a language on trial in the Rust engine", () => {
  it("is read there only behind its own switch", async () => {
    const [ruby, cpp, go, terraform, sql] = ["ruby", "cfamily", "go", "terraform", "sql"];
    const engines = async (trials: string, engine?: string): Promise<unknown> =>
      enginesOf(await build(trials, {}, engine));
    const old = "typescript";
    const today = { [ruby]: old, [cpp]: old, [terraform]: old, [sql]: old, scss: old, [go]: "rust" };
    expect(await engines("")).toEqual(today);
    expect(await engines("RUBY")).toEqual({ ...today, [ruby]: "rust" });
    expect(await engines("CPP")).toEqual({ ...today, [cpp]: "rust" });
    expect(await engines("TERRAFORM")).toEqual({ ...today, [terraform]: "rust" });
    expect(await engines("SQL")).toEqual({ ...today, [sql]: "rust" });
    expect(await engines("SCSS")).toEqual({ ...today, scss: "rust" });
    expect(await engines("CPP RUBY TERRAFORM SQL", "typescript")).toMatchObject({ ...today, [go]: "rust" });
  });

  it("answers what its rules can prove, and changes no answer of the other languages", async () => {
    const [today, trial] = [await build(""), await build("CPP RUBY")];
    // Ruby finds constants, variables and the methods of an object that the code names. No list of C and C++ is complete yet.
    const asked = [
      ["use.rb", 2, "Box", "box.rb:1"],
      ["box.rb", 3, "size", "box.rb:2"],
      ["kit.cpp", 3, "size", "kit.cpp:2"],
      ["row.c", 3, "width", "row.c:2"],
    ] as const;
    for (const [file, line, name, found] of asked) {
      expect(await targetOf(today, file, line, name), file).toMatch(/:\d+$/);
      expect(await targetOf(trial, file, line, name), file).toBe(found);
    }
    expect(namesIn(trial, "row.c")).toEqual(["width", "twice", "wide"]);
    const graph = await buildSymbolGraphDetailed(trial);
    expect([...graph.nodes.values()].map(({ file }) => file)).toContain(at("row.c"));
    const width = trial.byFile
      .get(fileIdentityKey(at("row.c")))!
      .locals.find(({ localName }) => localName === "width")!;
    const used = await findReferences(trial, { def: width });
    if (used.status !== "ok") throw new Error(used.reason);
    expect(used.referenceCoverage.state).toBe("complete");
    expect(used.references.map(({ file, range }) => `${path.basename(file)}:${range.start.line}`)).toEqual([
      "row.c:2",
      "row.c:3",
      "row.h:1",
    ]);

    for (const index of [today, trial]) {
      expect(await targetOf(index, "app.go", 5, "size")).toBe("app.go:3");
      const def = index.byFile
        .get(fileIdentityKey(at("app.go")))!
        .locals.find(({ localName }) => localName === "size")!;
      const uses = await findReferences(index, { def });
      if (uses.status !== "ok") throw new Error(uses.reason);
      expect(uses.referenceCoverage.state).toBe("complete");
      expect(uses.references.map(({ range }) => range.start.line)).toEqual([3, 5]);
    }
  });

  it("finds the names of a Terraform module, and shows them as they are written", async () => {
    const [today, trial] = [await build(""), await build("TERRAFORM")];
    const asked = [
      ["main.tf", 3, "region", "main.tf:1"],
      ["main.tf", 7, "region", "main.tf:3"],
      ["main.tf", 10, "net", "main.tf:5"],
      ["main.tf", 10, "id", "net/outputs.tf:1"],
      ["net/main.tf", 3, "region", "net/main.tf:1"],
      ["net/outputs.tf", 2, "main", "net/main.tf:2"],
    ] as const;
    for (const index of [today, trial]) {
      for (const [file, line, name, found] of asked) expect(await targetOf(index, file, line, name)).toBe(found);
      // The tables of the engine know `region` as `var.region` and as `local.region`.
      expect(namesIn(index, "main.tf")).toEqual(["region", "region", "net", "id"]);
      expect(namesIn(index, "net/main.tf")).toEqual(["region", "main"]);
      const kinds = [...index.byFile.get(fileIdentityKey(at("main.tf")))!.locals].map(({ kind }) => kind);
      expect(kinds).toEqual(["variable", "variable", "module", "output"]);
      const { locals, exports } = index.byFile.get(fileIdentityKey(at("net/main.tf")))!;
      expect(locals.at(-1)?.kind).toBe("resource");
      // Only what a call can give or take is for the code outside of the folder.
      expect(exports.map((entry) => ("exportedAs" in entry ? entry.exportedAs : ""))).toEqual(["region"]);
    }
    // Files of one folder are one module, so only a call makes one file depend on others.
    const edges = (index: ProjectIndex) =>
      index.graph.edges
        .flatMap(({ from, to }) => (from === at("main.tf") && to.type === "file" ? [to.path] : []))
        .sort();
    expect(edges(trial)).toEqual([at("net/main.tf"), at("net/outputs.tf")]);
    expect(edges(today)).toEqual(edges(trial));
    expect(trial.graph.edges.filter(({ from }) => from.startsWith(at("net")))).toEqual([]);
    // A change still reaches the other files of the module, and the module that calls it.
    const hunks = [{ oldStart: 1, newStart: 1, lines: ['+variable "region" { default = 1 }'] }];
    const changed = await locateChangedSymbols(trial, at("net/main.tf"), hunks);
    const impact = await analyzeImpact(trial, changed, [{ path: at("net/main.tf"), kind: "modified", hunks }], {
      depth: 3,
    });
    expect(impact.map(({ file }) => file).sort()).toEqual([at("main.tf"), at("net/main.tf"), at("net/outputs.tf")]);

    const region = trial.byFile.get(fileIdentityKey(at("main.tf")))!.locals[0]!;
    const uses = await findReferences(trial, { def: region });
    if (uses.status !== "ok") throw new Error(uses.reason);
    expect(uses.references.map(({ range }) => range.start.line)).toEqual([1, 3]);
    expect(uses.referenceCoverage.state).toBe("complete");
    const { symbols } = await workspaceSymbols({ root, query: "region", buildOptions: BUILD });
    expect(symbols.map(({ name }) => name)).toEqual(["region", "region", "region"]);
  });
  it("lists the exact script and composition uses of an exported class but not guessed keys", async () => {
    await fsp.writeFile(at("a.module.scss"), ".card {}\n.card-title {}\n");
    await fsp.writeFile(at("b.module.css"), '.row { composes: card from "./a.module.scss"; }\n.card {}\n');
    await fsp.writeFile(
      at("use.ts"),
      'import s, { card as named } from "./a.module.scss";\n' +
        'import * as all from "./a.module.scss";\n' +
        'import other from "./b.module.css";\n' +
        's.card; s["card"]; named; all.card; s.cardTitle; other.card; all.default["card"];\n' +
        "function shadow(s: { card: number }) { return s.card; }\n",
    );
    await fsp.writeFile(at("use.js"), 'const styles = require("./a.module.scss");\nstyles.card;\n');
    const index = await build("SCSS");
    const sites = async (line: number) => {
      const answer = await findReferences(index, { file: at("a.module.scss"), line, column: 2 });
      if (answer.status !== "ok") throw new Error(answer.reason);
      expect(answer.referenceCoverage.state).toBe("partial");
      return answer.references.map(({ file, range }) => [path.basename(file), range.start.line, range.start.column]);
    };
    expect(await sites(1)).toEqual([
      ["a.module.scss", 1, 2],
      ["b.module.css", 1, 18],
      ["use.js", 2, 8],
      ["use.ts", 1, 13],
      ["use.ts", 1, 21],
      ["use.ts", 4, 3],
      ["use.ts", 4, 12],
      ["use.ts", 4, 20],
      ["use.ts", 4, 31],
      ["use.ts", 4, 75],
    ]);
    expect(await sites(2)).toEqual([["a.module.scss", 2, 2]]);
  });

  it("opens a literal CSS Module class, not a shadow, id, global or computed name", async () => {
    for (const ext of ["css", "scss", "less"]) {
      await fsp.writeFile(
        at("x.module." + ext),
        ".card {}\n.card {}\n.card-title {}\n#badge {}\n:global(.foreign) {}\n",
      );
      await fsp.writeFile(
        at(ext + ".ts"),
        'import s, { card as named } from "./x.module.' +
          ext +
          '";\ns.card;\ns["card"];\nnamed;\ns.cardTitle;\ns.foreign;\ns.badge;\ns[key];\nfunction f(s: unknown) { return s.card; }\n',
      );
    }
    const off = await build("");
    const trial = await build("SCSS");
    for (const ext of ["css", "scss", "less"]) {
      const file = ext + ".ts";
      expect(await targetOf(off, file, 2, "card")).toBe("not_found");
      for (const [line, name] of [
        [2, "card"],
        [3, "card"],
        [4, "named"],
      ] as const) {
        expect(await targetOf(trial, file, line, name)).toBe("x.module." + ext + ":1");
      }
      const found = await goToDefinition(trial, { file: at(file), line: 5, column: 3 });
      if (found.status !== "ok") throw new Error(found.status);
      expect(found.provenance?.confidence).toBe("low");
      expect(path.basename(found.definition.file)).toBe("x.module." + ext);
      expect(found.definition.range.start.line).toBe(3);
      for (const [line, name] of [
        [6, "foreign"],
        [7, "badge"],
        [8, "key"],
        [9, "card"],
      ] as const) {
        expect(await targetOf(trial, file, line, name)).toBe("not_found");
      }
    }
  });

  it("keeps every upstream extension in its own list, even behind a local selector", async () => {
    await fsp.writeFile(at("_base.scss"), "%card { color: red; }\n.box { width: 1px; }\n");
    await fsp.writeFile(at("_barrel.scss"), '@forward "base";\n');
    await fsp.writeFile(
      at("page.scss"),
      '@use "barrel";\n%card { color: blue; }\n.box {}\n.probe { @extend %card; @extend .box; }\n',
    );
    await fsp.writeFile(at("other.scss"), "%card {} .box {}\n");
    const index = await build("SCSS");
    for (const [file, line] of [
      ["_base.scss", 1],
      ["_base.scss", 2],
      ["page.scss", 2],
      ["page.scss", 3],
    ] as const) {
      const result = await findReferences(index, { file: at(file), line, column: 2 });
      if (result.status !== "ok") throw new Error(result.reason);
      expect(result.references.map(({ file, range }) => [path.basename(file), range.start.line])).toEqual([
        [file, line],
        ["page.scss", 4],
      ]);
      const rename = await previewRename({
        root,
        handle: symbolId(result.definition),
        newName: "panel",
        buildOptions: BUILD,
      });
      expect(rename.safe).toBe(false);
    }
  });

  it("never opens the implicit namespace in an unresolved URL and marks a unique load path as likely", async () => {
    await fsp.writeFile(at("page.scss"), '@use "colors";\n');
    const open = async () => goToDefinition(await build("SCSS"), { file: at("page.scss"), line: 1, column: 7 });
    expect((await open()).status).toBe("not_found");
    await fsp.mkdir(at("lib/colors"), { recursive: true });
    await fsp.writeFile(at("lib/colors/_index.scss"), "$ink: red;\n");
    const unique = await open();
    if (unique.status !== "ok") throw new Error(unique.status);
    expect(unique.definition.file).toBe(at("lib/colors/_index.scss"));
    expect(unique.provenance?.confidence).toBe("low");
    await fsp.writeFile(at("lib/_colors.scss"), "$ink: green;\n");
    expect((await open()).status).toBe("not_found");
    await fsp.writeFile(at("_colors.scss"), "$ink: blue;\n");
    const relative = await open();
    if (relative.status !== "ok") throw new Error(relative.status);
    expect(relative.definition.file).toBe(at("_colors.scss"));
    expect(relative.provenance?.confidence).not.toBe("low");
  });

  it("lists selector patterns and imports the names of legacy partials into the graph", async () => {
    await fsp.writeFile(at("_lib.scss"), "$space: 2;\n@mixin spacing {}\n");
    await fsp.writeFile(at("page.scss"), '@import "lib";\n.p-#{$space} { @include spacing; }\n');
    const index = await build("SCSS");
    expect(namesIn(index, "page.scss")).toContain("p-#{$space}");
    expect(await targetOf(index, "page.scss", 2, "$space")).toBe("_lib.scss:1");
    const graph = await buildSymbolGraphDetailed(index, { scope: "imported" });
    const labels = graph.edges
      .filter(
        ({ from, to }) =>
          graph.nodes.get(from)?.file === at("page.scss") && graph.nodes.get(to)?.file === at("_lib.scss"),
      )
      .map(({ label }) => label);
    expect(labels).toEqual(expect.arrayContaining(["$space", "spacing"]));
  });

  it("keeps stylesheet selectors open and resolves Sass in the order written", async () => {
    const trial = await build("SCSS");
    expect(await targetOf(trial, "theme.scss", 3, "$ink-color")).toBe("theme.scss:1");
    for (const file of ["theme.scss", "theme.css", "theme.less"]) {
      const def = trial.byFile.get(fileIdentityKey(at(file)))!.locals.find(({ localName }) => localName === "card")!;
      const uses = await findReferences(trial, { def });
      if (uses.status !== "ok") throw new Error(uses.reason);
      expect(uses.referenceCoverage.state).toBe("partial");
      expect(uses.referenceCoverage.reasons).toContain("untracked_selector_uses");
      const rename = await previewRename({ root, handle: symbolId(def), newName: "panel", buildOptions: BUILD });
      expect(rename.safe).toBe(false);
    }
  });

  it("opens the sheet beside a declaration shim and counts only project uses of public Sass names", async () => {
    await fsp.writeFile(at("package.json"), '{"sass":"theme.scss"}');
    await fsp.writeFile(at("use.ts"), 'import a from "./x.module.scss";\na.card;\n');
    await fsp.writeFile(at("x.module.scss"), ".card {}\n");
    await fsp.writeFile(at("x.module.scss.d.ts"), "declare const a: { card: string }; export default a;\n");
    await fsp.writeFile(at("other.scss"), '@use "theme";\n.a { color: theme.$ink-color; }\n');
    const trial = await build("SCSS");
    expect(await targetOf(trial, "use.ts", 2, "card")).toBe("x.module.scss:1");
    const def = trial.byFile
      .get(fileIdentityKey(at("theme.scss")))!
      .locals.find(({ localName }) => localName === "$ink_color")!;
    const uses = await findReferences(trial, { def });
    if (uses.status !== "ok") throw new Error(uses.reason);
    expect(uses.referenceCoverage.state).toBe("complete");
    expect(uses.references.map(({ file }) => path.basename(file))).toContain("other.scss");
  });

  it("lists explicit and interpolated Sass uses and refuses selector renames", async () => {
    await fsp.writeFile(at("_ink.scss"), "$pen_color: red;\n");
    await fsp.writeFile(at("palette.scss"), '@forward "ink" as ui-* show $ui-pen-color;\n');
    await fsp.writeFile(
      at("app.scss"),
      '@use "palette";\n.#{palette.$ui-pen_color} { color: palette.$ui-pen-color; }\n',
    );
    const trial = await build("SCSS");
    const def = trial.byFile
      .get(fileIdentityKey(at("_ink.scss")))!
      .locals.find(({ localName }) => localName === "$pen_color")!;
    const list = await findReferences(trial, { def });
    if (list.status !== "ok") throw new Error(list.reason);
    expect(list.referenceCoverage.state).toBe("complete");
    expect(list.references.map(({ file }) => path.basename(file)).sort()).toEqual([
      "_ink.scss",
      "app.scss",
      "app.scss",
      "palette.scss",
    ]);
    const rename = await previewRename({ root, handle: symbolId(def), newName: "$tip", buildOptions: BUILD });
    expect(rename.safe).toBe(true);
    expect(rename.edits.map(({ newText }) => newText).sort()).toEqual(["$tip", "$ui-tip", "$ui-tip", "$ui-tip"]);
  });

  it("knows which SQL object had a name when a file ran", async () => {
    const trial = await build("SQL");
    const asked = [
      ["db/10_orders.sql", "bills", "db/2_orders.sql:2"],
      ["db/10_orders.sql", "amount", "db/2_orders.sql:1"],
      ["db/10_orders.sql", "id", "db/1_orders.sql:1"],
      ["db/10_orders.sql", "b", "db/10_orders.sql:1"],
    ] as const;
    for (const [file, name, found] of asked) expect(await targetOf(trial, file, 1, name), name).toBe(found);
    const symbols = listSymbols(trial, { file: at("db/1_orders.sql") });
    expect(symbols.map(({ name, kind }) => [name, kind])).toEqual([
      ["orders", "table"],
      ["id", "variable"],
      ["total", "variable"],
      ["big", "view"],
    ]);
    const orders = trial.byFile.get(fileIdentityKey(at("db/1_orders.sql")))!.locals[0]!;
    const uses = await findReferences(trial, { def: orders });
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

  it("gives another name in SQL only to what ends with its statement", async () => {
    const trial = await build("SQL");
    const rename = async (file: string, line: number, name: string) => {
      const text = await fsp.readFile(at(file), "utf8");
      const column = text.split("\n")[line - 1]!.lastIndexOf(name) + 1;
      const found = await goToDefinition(trial, { file: at(file), line, column });
      if (found.status !== "ok") throw new Error(found.reason);
      return await previewRename({ root, handle: symbolId(found.definition), newName: "fresh", buildOptions: BUILD });
    };
    const alias = await rename("db/10_orders.sql", 1, "b");
    expect([alias.safe, alias.edits.length]).toEqual([true, 2]);
    // A database that has run the file still has the old name.
    const table = await rename("db/1_orders.sql", 2, "orders");
    expect(table.safe).toBe(false);
    expect(table.unsafeSites.map(({ provenance }) => provenance.reason).join()).toContain("database");
  });

  it("neither takes nor leaves a stored index of the usual rules", async () => {
    const stored: BuildOptions = { cache: "disk" };
    for (const trials of ["", "CPP RUBY", "RUBY", "", "CPP RUBY"]) {
      const index = await build(trials, stored);
      // The Rust engine lists `@size` nowhere yet, and today's rules do not know it.
      expect(namesIn(index, "box.rb"), `Ruby with "${trials}"`).toContain("Box");
      // The Rust engine lists no parameter of C.
      expect(namesIn(index, "row.c"), `C with "${trials}"`).toContain("width");
      expect(namesIn(index, "row.c").includes("by"), `C with "${trials}"`).toBe(!trials.includes("CPP"));
    }
    // A header can become C++ with an edit.
    await fsp.writeFile(at("row.h"), "class Row { public: int width(); };\n");
    expect(await targetOf(await build("CPP RUBY", stored), "row.c", 3, "width")).toBe("row.c:2");
    expect(await targetOf(await build("CPP RUBY", stored), "app.go", 5, "size")).toBe("app.go:3");
  });
});
