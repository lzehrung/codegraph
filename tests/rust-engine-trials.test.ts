/**
 * Languages whose rules in the Rust engine are not finished yet. Nobody gets them without a switch, and with it they leave
 * the answers of other languages alone.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildProjectIndex,
  buildProjectIndexFromFiles,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  listSymbols,
  symbolId,
  type BuildOptions,
  type ProjectIndex,
} from "../src/index.js";
import { previewRename } from "../src/agent/rename-preview.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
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
  "db/1_orders.sql": "create table orders (id int, total int);\ncreate view big as select id from orders;\n",
  "db/2_orders.sql": "alter table orders rename column total to amount;\nalter table orders rename to bills;\n",
  "db/10_orders.sql": 'select b."amount", id from bills b;\n',
  "Book.swift": "struct Book { let pages: Int }\n",
  "Reader.swift": "extension Book {\n  func read(from index: Int) -> Int { pages - index }\n}\n",
  "src/Row.php":
    "<?php\nnamespace App;\nclass Row {\n  public ?Row $next = null;\n  public function read(): void {}\n}\n",
  "src/go.php": "<?php\nnamespace App;\nfunction go(Row $row): void { $row->next->read(); }\n",
  "bin/tool": "#!/usr/bin/env php\n<?php\nuse App\\Row;\n(new Row)->read();\n",
  "bin/other": "#!/bin/sh\nphp bin/tool\n",
  "composer.json": '{"autoload": {"psr-4": {"App\\\\": "src/"}}}\n',
  "App.swift": "func open(_ b: Book) -> Int { b.read(from: 1) }\n",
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
  for (const name of ["SQL", "SCSS", "SWIFT", "PHP"])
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
    const [ruby, cpp, go, sql] = ["ruby", "cfamily", "go", "sql"];
    const engines = async (trials: string, engine?: string): Promise<unknown> =>
      enginesOf(await build(trials, {}, engine));
    const old = "typescript";
    const today = { [ruby]: "rust", [cpp]: "rust", [sql]: old, scss: old, swift: old, php: old, [go]: "rust" };
    expect(await engines("")).toEqual(today);
    expect(await engines("SQL")).toEqual({ ...today, [sql]: "rust" });
    expect(await engines("SCSS")).toEqual({ ...today, scss: "rust" });
    expect(await engines("SWIFT")).toEqual({ ...today, swift: "rust" });
    expect(await engines("PHP")).toEqual({ ...today, php: "rust" });
    const older = { ...today, [ruby]: old, [cpp]: old };
    expect(await engines("SQL SCSS SWIFT PHP", "typescript")).toMatchObject(older);
  });

  it.each([
    ["local target", "Sources/Store", "Store", true],
    ["empty folder", "Sources/Store", "Store", false],
    ["missing folder", "Sources/Store", "Store", false],
    ["explicit path", "Library/Code", "Store", true],
    ["nested package", "Sources/Store", "Store", true],
    ["duplicate target", "Sources/Store", "Store", false],
    ["dependency product", "Sources/Store", "Vendor", false],
    ["unknown import", "Sources/Store", "Absent", false],
  ] as const)("keeps Swift module edges and resolves only visible names: %s", async (scenario, dir, name, found) => {
    const folder = scenario === "nested package" ? "pkg/" : "";
    const manifest = `${folder}Package.swift`;
    const app = `${folder}Sources/App/main.swift`;
    const store = `${folder}${dir}/Models/Order.swift`;
    const extra = scenario === "duplicate target" ? ', .target(name: "Store", path: "Elsewhere")' : "";
    const location = scenario === "explicit path" ? `, path: "${dir}"` : "";
    const product = '.product(name: "Vendor", package: "external")';
    const source =
      'import PackageDescription\nlet package = Package(name: "Shop", targets: [' +
      `.target(name: "Store"${location}), .executableTarget(name: "App", dependencies: ["Store", ${product}])${extra}])\n`;
    await fsp.mkdir(path.dirname(at(app)), { recursive: true });
    await fsp.writeFile(at(manifest), source);
    await fsp.writeFile(at(app), `import ${name}\nlet item = Order()\n`);
    if (scenario === "empty folder") await fsp.mkdir(at(`${folder}${dir}`), { recursive: true });
    else if (scenario !== "missing folder") {
      await fsp.mkdir(path.dirname(at(store)), { recursive: true });
      await fsp.writeFile(at(store), "public struct Order {}\n");
    }
    const trial = await build("SWIFT");
    const edges = (file: string) => trial.graph.edges.filter(({ from }) => from === at(file));
    const edge = (file: string, raw: string) => ({ from: at(file), to: { type: "external", name: raw }, raw });
    expect(edges(manifest)).toEqual([edge(manifest, "PackageDescription")]);
    expect(edges(app)).toEqual([edge(app, name)]);
    expect(await targetOf(trial, app, 2, "Order")).toBe(found ? `${store}:1` : "not_found");
    expect(await targetOf(trial, "Reader.swift", 2, "pages")).toBe("Book.swift:1");
  });

  it("keeps a Swift observer's implicit argument out of navigation and rename edits", async () => {
    const file = at("Card.swift");
    const observer = "var current = 0 { didSet { print(oldValue) } }";
    await fsp.writeFile(file, ["let oldValue = 5", observer, "print(oldValue)"].join("\n"));
    const trial = await build("SWIFT");
    const column = observer.indexOf("oldValue") + 1;
    expect(await goToDefinition(trial, { file, line: 2, column })).toMatchObject({
      status: "not_found",
      reason: "The language gives this name",
    });
    const def = trial.byFile.get(fileIdentityKey(file))!.locals.find(({ localName }) => localName === "oldValue")!;
    const rename = await previewRename({ root, handle: symbolId(def), newName: "prior", buildOptions: BUILD });
    expect(rename.safe).toBe(true);
    expect(rename.edits.map(({ range }) => range.start.line).sort()).toEqual([1, 3]);
  });

  it("renames the Swift storage and projection together, without touching a local with the same prefix", async () => {
    const file = path.join(root, "Wrapper.swift");
    await fsp.writeFile(
      file,
      [
        "@propertyWrapper struct Field { var wrappedValue: Int; var projectedValue: Int { wrappedValue } }",
        "struct Note {",
        "  @Field var score: Int = 0",
        "  func read() { print(_score, $score, score) }",
        "  func other(_ _score: Int) { print(_score) }",
        "}",
      ].join("\n"),
    );
    const trial = await build("SWIFT");
    const def = trial.byFile.get(fileIdentityKey(file))!.locals.find(({ localName }) => localName === "score")!;
    const rename = await previewRename({ root, handle: symbolId(def), newName: "points", buildOptions: BUILD });
    expect(rename.safe).toBe(true);
    expect(rename.edits.map((edit) => edit.newText).sort()).toEqual(["$points", "_points", "points", "points"]);
  });

  it.each(["storyboard", "xib", "strings"])("protects a Swift name used in a .%s resource", async (extension) => {
    await fsp.writeFile(path.join(root, `View.${extension}`), '<outlet property="pages" />');
    const trial = await build("SWIFT");
    const mod = trial.byFile.get(fileIdentityKey(path.join(root, "Book.swift")))!;
    const def = mod.locals.find(({ localName }) => localName === "pages")!;
    const rename = await previewRename({ root, handle: symbolId(def), newName: "count", buildOptions: BUILD });
    expect(rename.safe).toBe(false);
    expect(rename.unsafeSites.some((site) => site.provenance.reason?.includes(extension))).toBe(true);
  });

  it("uses the enclosing Swift type for a default and the instance for a bare read", async () => {
    const file = at("Card.swift");
    const lines = [
      "struct Card {",
      "    static let size = 1",
      "    let size = 2",
      "    func show(size: Int = size) -> Int { size }",
      "    func read() -> Int { size }",
      "}",
    ];
    await fsp.writeFile(file, lines.join("\n"));
    const trial = await build("SWIFT");
    const line = lines[3]!;
    const argument = line.indexOf("size");
    const value = line.indexOf("size", argument + 1);
    const body = line.lastIndexOf("size");
    for (const [column, start] of [
      [value, { line: 2 }],
      [body, { line: 4, column: argument + 1 }],
    ] as const) {
      expect(await goToDefinition(trial, { file, line: 4, column: column + 1 })).toMatchObject({
        status: "ok",
        definition: { range: { start } },
      });
    }
    expect(await targetOf(trial, "Card.swift", 5, "size")).toBe("Card.swift:3");
  });

  it("distinguishes Swift return types from suggestions about closure arguments", async () => {
    const file = at("Library.swift");
    const callback = "  books.forEach { $0.read(from: 0) }";
    const contents = [
      "enum Shelf { case fiction }",
      "func choose(_ shelf: Shelf) -> Book { Book(pages: 1) }",
      "func show(_ books: [Book]) {",
      "  choose(.fiction).read(from: 1)",
      callback,
      "}",
    ];
    await fsp.writeFile(file, contents.join("\n"));
    const trial = await build("SWIFT");
    expect(await targetOf(trial, "Library.swift", 4, "fiction")).toBe("Library.swift:1");
    expect(await targetOf(trial, "Library.swift", 4, "read")).toBe("Reader.swift:2");
    const guess = await goToDefinition(trial, { file, line: 5, column: callback.indexOf("read") + 1 });
    expect(guess).toMatchObject({
      status: "ok",
      definition: { file: at("Reader.swift"), localName: "read" },
      provenance: { confidence: "low" },
    });
    const graph = await buildSymbolGraphDetailed(trial);
    const calls = graph.edges.filter(({ label, site }) => label === "calls" && site?.file === file);
    const lines = calls.map(({ site }) => site?.range.start.line);
    expect(lines).toContain(4);
    expect(lines).not.toContain(5);
  });

  it("chooses a Swift overload and its label across a class boundary", async () => {
    const file = at("Bases.swift");
    const lines = [
      "class Parent { func send(x: Int) {} }",
      "class Child: Parent { func send(x: String) {} }",
      "func run(_ value: Child) { value.send(x: 4) }",
    ];
    await fsp.writeFile(file, lines.join("\n"));
    const trial = await build("SWIFT");
    for (const token of ["send", "x:"]) {
      const column = lines[2]!.indexOf(token) + 1;
      expect(await goToDefinition(trial, { file, line: 3, column })).toMatchObject({
        status: "ok",
        definition: { range: { start: { line: 1, column: lines[0]!.indexOf(token) + 1 } } },
      });
    }
  });

  it("offers only a suggestion for a Swift overload when the deciding type or constraint is unknown", async () => {
    const file = at("Types.swift");
    const lines = [
      "struct Box<T> { func paint() {} }",
      "extension Box where T: Equatable { func paint() {} }",
      "extension Box where T: Hashable { func render() { paint() } }",
      "class Base { func draw(x: Int) {} }",
      "class Child: Base { func draw(x: String) {} }",
      "func render(_ c: Child) { c.draw(x: unknown()) }",
    ];
    await fsp.writeFile(file, lines.join("\n"));
    const trial = await build("SWIFT");
    for (const [line, token] of [
      [3, "paint"],
      [6, "draw"],
      [6, "x:"],
    ] as const) {
      const column = lines[line - 1]!.indexOf(token) + 1;
      expect(await goToDefinition(trial, { file, line, column })).toMatchObject({
        status: "ok",
        provenance: { confidence: "low" },
      });
    }
    const graph = await buildSymbolGraphDetailed(trial);
    const calls = graph.edges.filter(({ label, site }) => label === "calls" && site?.file === file);
    expect(calls).toEqual([]);
  });

  it("opens Swift members and their argument labels, and moves calls with the extension", async () => {
    const trial = await build("SWIFT");
    expect(await targetOf(trial, "Reader.swift", 1, "Book")).toBe("Book.swift:1");
    expect(await targetOf(trial, "Reader.swift", 2, "pages")).toBe("Book.swift:1");
    for (const token of ["read", "from"]) {
      expect(await targetOf(trial, "App.swift", 1, token)).toBe("Reader.swift:2");
    }
    const def = trial.byFile
      .get(fileIdentityKey(at("Reader.swift")))!
      .locals.find(({ localName }) => localName === "read")!;
    const uses = await findReferences(trial, { def });
    if (uses.status !== "ok") throw new Error(uses.reason);
    expect(uses.referenceCoverage.state).toBe("complete");
    expect(uses.references.map(({ file }) => path.basename(file))).toContain("App.swift");
    const rename = await previewRename({ root, handle: symbolId(def), newName: "load", buildOptions: BUILD });
    expect(rename.safe).toBe(true);
    expect(rename.edits.map(({ file }) => path.basename(file)).sort()).toEqual(["App.swift", "Reader.swift"]);
    const taken = await previewRename({ root, handle: symbolId(def), newName: "pages", buildOptions: BUILD });
    expect(taken.safe).toBe(false);
    expect(await targetOf(trial, "app.go", 5, "size")).toBe("app.go:3");
  });

  it("answers what its rules can prove, and changes no answer of the other languages", async () => {
    const [today, trial] = [await build(""), await build("SWIFT")];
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
    expect(namesIn(trial, "row.c")).toEqual(["width", "twice", "wide", "by"]);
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

  it("reads PHP scripts without an ending, and finds classes where Composer looks for them", async () => {
    const trial = await build("PHP");
    expect(await targetOf(trial, "src/go.php", 3, "read")).toBe("src/Row.php:5");
    expect(await targetOf(trial, "bin/tool", 4, "read")).toBe("src/Row.php:5");
    expect(trial.byFile.has(fileIdentityKey(at("bin/other")))).toBe(false);
    const read = trial.byFile.get(fileIdentityKey(at("src/Row.php")))!.locals.find((def) => def.localName === "read")!;
    const uses = await findReferences(trial, { def: read });
    if (uses.status !== "ok") throw new Error(uses.reason);
    expect(uses.references.map(({ file, range }) => `${path.basename(file)}:${range.start.line}`)).toEqual(
      expect.arrayContaining(["Row.php:5", "go.php:3", "tool:4"]),
    );

    await fsp.writeFile(at("composer.json"), '{"autoload": {"psr-4": {"Other\\\\": "src/"}}}\n');
    const moved = await build("PHP");
    expect(await targetOf(moved, "src/go.php", 3, "Row")).toBe("not_found");
  });

  it.each(["off", "memory", "disk"] as const)("follows the first line of a script (%s cache)", async (cache) => {
    const text = await fsp.readFile(at("bin/tool"), "utf8");
    const has = async (trials: string): Promise<boolean> => {
      vi.stubEnv("CODEGRAPH_RUST_PHP", trials);
      const index = await buildProjectIndexIncremental(root, { ...BUILD, cache });
      const listed = await buildProjectIndexFromFiles(root, [at("bin/tool"), at("src/Row.php")], BUILD);
      const isListed =
        namesIn(index, "src/Row.php").includes("Row") && index.byFile.has(fileIdentityKey(at("bin/tool")));
      expect(!!listed.byFile.get(fileIdentityKey(at("bin/tool")))?.imports.length).toBe(isListed);
      return isListed;
    };
    expect(await has("1")).toBe(true);
    await fsp.writeFile(at("bin/tool"), text.replace("env php", "env sh"));
    expect(await has("1")).toBe(false);
    await fsp.writeFile(at("bin/tool"), text);
    expect(await has("1")).toBe(true);
    expect(await has("")).toBe(false);
  });

  it("neither takes nor leaves a stored index of the usual rules", async () => {
    const stored: BuildOptions = { cache: "disk" };
    for (const engine of ["rust", "typescript", "rust", "typescript", "rust"]) {
      const index = await build(engine === "rust" ? "SWIFT" : "", stored, engine);
      expect(namesIn(index, "Book.swift"), `Swift with "${engine}"`).toContain("Book");
      expect(namesIn(index, "box.rb"), `Ruby with "${engine}"`).toContain("Box");
      expect(namesIn(index, "row.c"), `C with "${engine}"`).toEqual(expect.arrayContaining(["width", "by"]));
    }
    // A header can become C++ with an edit.
    await fsp.writeFile(at("row.h"), "class Row { public: int width(); };\n");
    const index = await build("SWIFT", stored);
    expect(await targetOf(index, "row.c", 3, "width")).toBe("row.c:2");
    expect(await targetOf(index, "app.go", 5, "size")).toBe("app.go:3");
  });
});
