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
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

const BUILD: BuildOptions = { cache: "off", threads: 2, useNativeWorkers: false, logLevel: "silent" };
const FILES = {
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
  for (const name of ["CPP", "RUBY", "SQL", "SWIFT"])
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
    const today = { [ruby]: old, [cpp]: old, [sql]: old, swift: old, [go]: "rust" };
    expect(await engines("")).toEqual(today);
    expect(await engines("RUBY")).toEqual({ ...today, [ruby]: "rust" });
    expect(await engines("CPP")).toEqual({ ...today, [cpp]: "rust" });
    expect(await engines("SQL")).toEqual({ ...today, [sql]: "rust" });
    expect(await engines("SWIFT")).toEqual({ ...today, swift: "rust" });
    expect(await engines("CPP RUBY SQL SWIFT", "typescript")).toMatchObject({ ...today, [go]: "rust" });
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
