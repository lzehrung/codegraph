/**
 * C# in the Rust engine. The rules for names have their tests in
 * `engine/tests/csharp.rs`. Here stands what a build does with them: the switch, project files, markup, and what is kept.
 */
import { existsSync, realpathSync } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import { type AgentProjectSnapshot } from "../src/agent/session.js";
import { FLAG } from "../src/engine/modules.js";
import { engineFileOf, type EngineHistory } from "../src/engine/view.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  symbolId,
  type BuildOptions,
  type ProjectIndex,
} from "../src/index.js";
import { buildDiscoveredProjectIndex } from "../src/indexer/build-index.js";
import type { Range } from "../src/types.js";
import { readCsharpManifests } from "../src/util/csharp-project-usings.js";
import { normalizePath } from "../src/util/paths.js";
import { everything } from "./helpers/engine-answers.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { coldSnapshot, requestAt } from "./helpers/warm-builds.js";

const BUILD: BuildOptions = { cacheStrict: false, threads: 2, useNativeWorkers: false, logLevel: "silent" };
const COLD: BuildOptions = { ...BUILD, cache: "off" };
const ITEM = (item: string): string => `<ItemGroup><Using ${item} /></ItemGroup>`;
const USING = (item: string): string => `<Project>${ITEM(item)}</Project>\n`;
const MAIN =
  "class Main { Box box; Saw saw; Part part; Lamp lamp; Part.Inner inner; void Go(int size) { Go(size); } }\n";
const FILES: Readonly<Record<string, string>> = {
  "App.csproj": USING('Include="Kit"'),
  "src/Main.cs": `using Tools;\nnamespace App;\n${MAIN}`,
  "src/Part.cs": "namespace App;\npartial class Part { }\n",
  "kit/Box.cs": "namespace Kit;\npublic class Box { }\n",
  "tools/Saw.cs": "namespace Tools;\npublic class Saw { }\n",
  "light/Lamp.cs": "namespace Light { public class Lamp { } }\n",
};

let root: string;

beforeEach(async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  root = await createTempProjectRoot(
    "cg-rust-csharp-",
    Object.entries(FILES).map(([file, contents]) => ({ path: file, contents })),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const at = (file: string): string => normalizePath(path.join(root, file));

async function write(file: string, text: string): Promise<void> {
  await fsp.mkdir(path.dirname(at(file)), { recursive: true });
  await fsp.writeFile(at(file), text);
}

async function readManifestTexts(files: string[]): Promise<{ path: string; text: string }[]> {
  const known = files.filter((file) => existsSync(file));
  return await Promise.all(known.map(async (file) => ({ path: file, text: await fsp.readFile(file, "utf8") })));
}

/** Where the types of the variables of `src/Main.cs` are declared. */
async function types(index: ProjectIndex): Promise<string[]> {
  const line = (await fsp.readFile(at("src/Main.cs"), "utf8")).split("\n").indexOf(MAIN.trim()) + 1;
  const places = ["Box", "Saw", "Part", "Lamp", "Inner"].map(async (token) => {
    const found = await goToDefinition(index, await requestAt(root, { file: "src/Main.cs", line, token }));
    return found.status === "ok" ? path.posix.relative(normalizePath(root), found.definition.file) : "";
  });
  return await Promise.all(places);
}

describe("C# in the Rust engine", () => {
  it("keeps internal and protected internal methods distinct in declaration columns", async () => {
    await write(
      "Generated.cs",
      `partial class Generated {
  internal static partial int Fill();
  protected internal static partial int Extend();
  int Read() => Fill();
}
`,
    );
    const index = await buildProjectIndex(root, COLD);
    const site = await requestAt(root, { file: "Generated.cs", line: 4, token: "Fill" });
    const answer = await goToDefinition(index, site);
    expect(answer).toMatchObject({ status: "ok", definition: { localName: "Fill", range: { start: { line: 2 } } } });
    const file = engineFileOf(index, at("Generated.cs"))!;
    const declarations = file.view.declarationsOf(file.number);
    const guarded: string[] = [];
    for (let place = 0; place < declarations.length; place += 1) {
      if (declarations.has(place, FLAG.guarded)) guarded.push(declarations.nameAt(place));
    }
    expect(guarded).toEqual(["Extend"]);
  });

  it("distinguishes static methods from instance calls and extension receivers", async () => {
    await write(
      "Calls.cs",
      `public class Widget {
 public Widget(int size) { }
 public static int Twice(int n) => 2 * n;
 public int Size() => Twice(4);
}
public static class Extensions {
 public static int Width(this Widget item) => item.Size();
}
public class Caller {
 public int Read() => new Widget(Widget.Twice(2)).Width();
}
`,
    );
    const index = await buildProjectIndex(root, COLD);
    const locals = [...index.byFile.values()].find(({ file }) => file === at("Calls.cs"))!.locals;
    const methods = locals.flatMap(({ localName, callable }) =>
      callable ? [[localName, callable.kind, callable.arity?.minArgs]] : [],
    );
    expect(methods).toEqual([
      ["Twice", "static-method", 1],
      ["Size", "instance-method", 0],
      ["Width", "instance-method", 0],
      ["Read", "instance-method", 0],
    ]);
    const graph = await buildSymbolGraphDetailed(index);
    const calls = graph.edges.filter(({ from, label }) => label === "calls" && graph.nodes.get(from)!.name === "Read");
    expect(calls.map(({ to }) => graph.nodes.get(to)!.name).sort()).toEqual(["Twice", "Width"]);
  });

  it("keeps JVM static import metadata off C# methods, including those in extension blocks", async () => {
    await write(
      "Methods.cs",
      `namespace Forms {
class Lid57 { public static Lid57 Create() => new Lid57(); }
class Box57 { public int Size57; }
static class More57 {
  extension(Box57 box) { public int Double57 => box.Size57 * 2; public int Grow57(int by) => box.Size57 + by; }
  extension(Lid57) { public static Lid57 Small57() => new Lid57(); }
}
}`,
    );
    await write("Factory.java", "public class Factory { public static int make() { return 1; } }");
    const index = await buildProjectIndex(root, COLD);
    const locals = [...index.byFile.values()].flatMap((module) => module.locals);
    for (const name of ["Create", "Small57"]) {
      const method = locals.find(({ localName }) => localName === name);
      expect(method?.callable?.kind, name).toBe("static-method");
      expect(method).not.toHaveProperty("jvmStaticMember");
      expect(method).not.toHaveProperty("jvmTypeOwnerStartIndex");
    }
    expect(locals.find(({ localName }) => localName === "make")).toMatchObject({
      jvmStaticMember: true,
      jvmTypeOwnerStartIndex: "public class ".length,
    });
  });

  it("knows what a project file uses for all of its files", async () => {
    const found = async (): Promise<string[]> => await types(await buildProjectIndex(root, COLD));
    expect(await found()).toEqual(["kit/Box.cs", "tools/Saw.cs", "src/Part.cs", "", ""]);
    await write("Directory.Build.props", USING('Include="Light"'));
    expect(await found()).toEqual(["kit/Box.cs", "tools/Saw.cs", "src/Part.cs", "light/Lamp.cs", ""]);
    // A project can take away what all others have.
    await write("App.csproj", USING('Remove="Light"'));
    expect(await found()).toEqual(["", "tools/Saw.cs", "src/Part.cs", "", ""]);
    await write("App.csproj", USING('Include="Kit.Box" Alias="Lamp"'));
    expect((await found())[0]).toBe("");
    // It can take them from another file, but nobody knows what holds in a build.
    await fsp.rm(at("Directory.Build.props"));
    const imports = '<Import Project="$(MSBuildThisFileDirectory)build\\all.props" />';
    const notes = '<!-- <Using Include="Light" /> -->';
    await write(
      "App.csproj",
      `<Project>${imports}${notes}${ITEM(`Include="Light" Condition="'$(X)' == ''"`)}</Project>\n`,
    );
    await write(
      "build/all.props",
      '<Project><Import Project="more.props" /><Import Project="../App.csproj" /></Project>\n',
    );
    await write("build/more.props", USING('Include="Kit"'));
    expect(await found()).toEqual(["kit/Box.cs", "tools/Saw.cs", "src/Part.cs", "", ""]);
    const lamp = await requestAt(root, { file: "light/Lamp.cs", line: 1, token: "Lamp" });
    const uses = await findReferences(await buildProjectIndex(root, COLD), lamp);
    expect(uses.status === "ok" && uses.referenceCoverage.state).toBe("partial");
  });

  it("shows what a file declares, and depends on what its names mean", async () => {
    const lines = [
      "using System.Text;",
      "using Tools;",
      "using Light;",
      "namespace App;",
      "interface IShop { int Count { get; } }",
      "class Shop<T> : IShop { Part part; public Shop(Box box) { Fill(1); } public int Count => 1; void Fill(int by) { new Saw(); } }",
      '/// <summary>Beside <see cref="Lamp"/>.</summary>',
      "enum Color { Red }",
      "internal class Own { }",
    ];
    await write("src/Shop.cs", lines.join("\n"));
    const index = await buildProjectIndex(root, COLD);
    const shop = [...index.byFile.values()].find(({ file }) => file === at("src/Shop.cs"))!;
    const show = (text: string): string => text.replace(`${normalizePath(root)}/`, "");
    // Neither the constructor nor the namespace or the type parameter is a symbol of its own.
    expect(shop.locals.map(({ localName, kind, isMember }) => `${kind} ${isMember ? "." : ""}${localName}`)).toEqual([
      "interface IShop",
      "variable .Count",
      "class Shop",
      "variable .part",
      "variable box",
      "variable .Count",
      "function .Fill",
      "variable by",
      "type Color",
      "variable .Red",
      "class Own",
    ]);
    // What is private stays in its type, and an internal type in its project.
    expect(shop.exports.map((entry) => entry.type === "local" && entry.exportedAs)).toEqual([
      "IShop",
      "Count",
      "Shop",
      "Count",
      "Color",
      "Red",
    ]);
    const edges = index.graph.edges.filter(({ from }) => from === shop.file);
    // Nothing uses `Light`, and documentation runs nothing. The namespace around the code needs no `using`.
    expect(edges.map(({ to, raw }) => `${to.type === "file" ? show(to.path) : to.name} ${raw}`)).toEqual([
      "System.Text System.Text",
      "src/Part.cs App",
      "kit/Box.cs Kit",
      "tools/Saw.cs Tools",
    ]);
    expect(shop.imports.map(({ kind, from }) => `${kind} ${from}`)).toEqual([
      "star System.Text",
      "star Kit",
      "star Tools",
    ]);
    const graph = await buildSymbolGraphDetailed(index, { logLevel: "silent" });
    const nameOf = (id: string): string => {
      const { kind, name } = graph.nodes.get(id)!;
      return `${kind} ${name}`;
    };
    const own = graph.edges.filter(({ from }) => graph.nodes.get(from)!.file === shop.file);
    expect(own.map(({ from, to, label }) => `${nameOf(from)} ${label} ${nameOf(to)}`).sort()).toEqual([
      "class Shop calls function Fill",
      "class Shop implements interface IShop",
      "class Shop uses class Box",
      "function Fill instantiates class Saw",
      "function Fill member_of class Shop",
      "function Fill uses class Saw",
    ]);
  });

  it("opens an internal type from another file of the project, and not one of another namespace", async () => {
    await write("src/Hidden.cs", "namespace App;\ninternal class Hidden { }\n");
    await write("src/Other.cs", "namespace Elsewhere;\ninternal class Hidden { }\n");
    const use = "namespace App;\nclass Consumer { object Make() => new Hidden(); }\n";
    await write("src/Consumer.cs", use);
    const index = await buildProjectIndex(root, COLD);
    const column = use.split("\n")[1]!.indexOf("Hidden") + 1;
    const found = await goToDefinition(index, { file: at("src/Consumer.cs"), line: 2, column });
    expect(found).toMatchObject({
      status: "ok",
      definition: { file: at("src/Hidden.cs"), range: { start: { line: 2 } } },
    });

    const filesOf = async (file: string): Promise<string[]> => {
      const uses = await findReferences(index, { file: at(file), line: 2, column: 16 });
      if (uses.status !== "ok") throw new Error(uses.reason);
      return uses.references.map((reference) => path.basename(reference.file)).sort();
    };
    expect(await filesOf("src/Hidden.cs")).toEqual(["Consumer.cs", "Hidden.cs"]);
    expect(await filesOf("src/Other.cs")).toEqual(["Other.cs"]);
  });

  it("shows an interface, an alias and a marked name for what they are", async () => {
    await Promise.all(Object.keys(FILES).map(async (file) => await fsp.rm(at(file))));
    await write(
      "Kit.cs",
      "namespace Kit { public interface Runs { int Go(); } public class Tool { public static int Size; } }\n",
    );
    await write("Use.cs", "using T = Kit.Tool;\nclass @class : Kit.Runs { public int Go() => T.Size; }\n");
    const index = await buildProjectIndex(root, COLD);
    const graph = await buildSymbolGraphDetailed(index, { logLevel: "silent" });
    const show = (id: string): string => `${graph.nodes.get(id)!.kind} ${graph.nodes.get(id)!.name}`;
    const own = graph.edges.filter(({ from }) => graph.nodes.get(from)!.file.endsWith("Use.cs"));
    expect(own.map(({ from, to, label }) => `${show(from)} ${label} ${show(to)}`).sort()).toEqual([
      "class @class implements interface Runs",
      "function Go implements_member function Go",
      "function Go member_of class @class",
      "function Go uses class Tool",
    ]);
  });

  it("opens what another name stands for, and lists its uses with those of the type", async () => {
    await Promise.all(Object.keys(FILES).map(async (file) => await fsp.rm(at(file))));
    await write(
      "Kit.cs",
      "namespace Kit { public class Box { public static int Size; } public class Lid { public static int Size; } }\n",
    );
    await write("Names.cs", "global using Far = Kit.Box;\nglobal using Decoy = Kit.Lid;\n");
    const use = "class Use { int Go() => Near.Size + Far.Size + Decoy.Size + Box.Size; }";
    await write("Use.cs", `using Near = Kit.Box;\nusing Box = Kit.Lid;\n${use}\n`);
    const snapshot = await coldSnapshot(root);
    type Place = { file: string; range: { start: { line: number; column: number } } };
    const show = ({ file, range }: Place): string => `${path.basename(file)}:${range.start.line}:${range.start.column}`;
    const opened = async (line: number, token: string): Promise<string> => {
      const found = await goToDefinition(snapshot.index, await requestAt(root, { file: "Use.cs", line, token }));
      return found.status === "ok" ? show(found.definition) : found.reason;
    };
    const listed = async (file: string, token: string): Promise<string[]> => {
      const uses = await findReferences(snapshot.index, await requestAt(root, { file, line: 1, token }));
      if (uses.status !== "ok") throw new Error(uses.reason);
      return [uses.referenceCoverage.state, ...uses.references.map(show).sort()];
    };
    const [box, lid] = ["Kit.cs:1:30", "Kit.cs:1:75"];
    const places = ["Near", "Far", "Decoy", "Box"].map(async (token) => await opened(3, token));
    expect(await Promise.all(places)).toEqual([box, box, lid, lid]);
    const written = ["Names.cs:1:24", "Use.cs:1:18"];
    expect(await listed("Kit.cs", "Box")).toEqual(["complete", box, ...written, "Use.cs:3:25", "Use.cs:3:37"]);
    // In its own line the name is something itself, and a new name for the type leaves it alone.
    expect(await opened(1, "Near")).toBe("Use.cs:1:7");
    expect(await listed("Use.cs", "Near")).toEqual(["complete", "Use.cs:1:7", "Use.cs:3:25"]);
    const found = await goToDefinition(
      snapshot.index,
      await requestAt(root, { file: "Kit.cs", line: 1, token: "Box" }),
    );
    if (found.status !== "ok") throw new Error(found.reason);
    const handle = symbolId(found.definition);
    const { safe, edits } = await previewRenameInSnapshot(snapshot, { root, handle, newName: "Crate" });
    expect([safe, ...edits.map(show).sort()]).toEqual([true, box, ...written]);
  });

  it("lists the calls of a constructor without the other parts of its class", async () => {
    await Promise.all(Object.keys(FILES).map(async (file) => await fsp.rm(at(file))));
    await write("Box.cs", "partial class Box {\n  public Box(int by) { }\n  static Box Make() => new Box(1);\n}\n");
    await write("Box.Part.cs", "partial class Box { }\n");
    const found = await findReferences(await buildProjectIndex(root, COLD), {
      file: at("Box.cs"),
      line: 2,
      column: 10,
    });
    if (found.status !== "ok") throw new Error(found.reason);
    expect(found.referenceCoverage.state).toBe("complete");
    const show = ({ file, range }: { file: string; range: Range }): string =>
      `${path.posix.relative(normalizePath(root), file)}:${range.start.line}`;
    expect(found.references.map(show)).toEqual(["Box.cs:2", "Box.cs:3"]);
  });

  it("opens what a name most likely means, and says that nobody has proven it", async () => {
    const inner = "class Inner : Controller { int Go() => Most; }";
    await write("Page.cs", `using Package;\nclass Page {\n  const int Most = 1;\n  ${inner}\n}\n`);
    const index = await buildProjectIndex(root, COLD);
    const place = await requestAt(root, { file: "Page.cs", line: 4, token: "Most" });
    expect(await goToDefinition(index, place)).toMatchObject({
      status: "ok",
      definition: { localName: "Most", range: { start: { line: 3 } } },
      provenance: { confidence: "low" },
    });
    // The base from the package can have a `Most` as well.
    expect(await findReferences(index, place)).toMatchObject({
      status: "ok",
      definition: { localName: "Most" },
      referenceCoverage: { state: "partial" },
    });
  });

  it("answers for another build about names in a part that the usual one leaves out", async () => {
    const lid = (before: string): string =>
      `\uFEFF#if OLD\nnamespace Kit;\n${before}public class Lid { public int Size; }\n#endif\n`;
    await write("kit/Lid.cs", lid(""));
    const user = "class Use {\n#if OLD\n  int Go(Lid lid, Box box) => lid.Size + Gone;\n#endif\n}\n";
    await write("src/Use.cs", user);
    const options: BuildOptions = { ...BUILD, cache: "disk" };
    const opened = async (index: ProjectIndex, token: string): Promise<string> => {
      const found = await goToDefinition(index, await requestAt(root, { file: "src/Use.cs", line: 3, token }));
      if (found.status !== "ok") return found.reason;
      const { file, localName, range } = found.definition;
      return `${path.basename(file)}:${range.start.line}:${range.start.column} ${localName} ${found.provenance?.confidence}`;
    };
    const all = async (index: ProjectIndex): Promise<string[]> => {
      return await Promise.all(["Lid", "Size", "Box", "Gone"].map(async (token) => await opened(index, token)));
    };
    const gone = "Only another build reads this name";
    const first = await buildProjectIndexIncremental(root, options);
    expect(await all(first)).toEqual([
      "Lid.cs:3:14 Lid medium",
      "Lid.cs:3:31 Size medium",
      "Box.cs:2:14 Box medium",
      gone,
    ]);
    // A list that is asked for there is that of the declaration, and knows that another build has one more use.
    const uses = await findReferences(first, await requestAt(root, { file: "src/Use.cs", line: 3, token: "Box" }));
    expect(uses).toMatchObject({ definition: { localName: "Box" }, referenceCoverage: { state: "partial" } });
    await write("kit/Lid.cs", lid("\n"));
    const second = await buildProjectIndexIncremental(root, options);
    expect((await all(second)).slice(0, 2)).toEqual(["Lid.cs:4:14 Lid medium", "Lid.cs:4:31 Size medium"]);
  });

  it("renames an override, an interface member, labels, nameof and documentation together", async () => {
    await Promise.all(Object.keys(FILES).map(async (file) => await fsp.rm(at(file))));
    const program = (name: string, parameter: string): Readonly<Record<string, string>> => ({
      // A byte order mark is no part of a line.
      "Shape.cs": `\uFEFFinterface IShape { int ${name}(int ${parameter}); } abstract class Shape : IShape { public abstract int ${name}(int by); }\n`,
      "Box.cs": `/// <summary><see cref="${name}"/></summary>\nclass Box : Shape { public override int ${name}(int by) => by; }\n`,
      "Use.cs": `class Use { string Go(IShape shape) => shape.${name}(${parameter}: 1) + nameof(IShape.${name}); }\nclass Decoy { int Size(int by) => by; }\n`,
    });
    const before = program("Size", "by");
    for (const [file, text] of Object.entries(before)) await write(file, text);
    const preview = async (token: string, newName: string): Promise<Record<string, string>> => {
      const snapshot = await coldSnapshot(root);
      const place = await requestAt(root, { file: "Shape.cs", line: 1, token });
      const found = await goToDefinition(snapshot.index, place);
      if (found.status !== "ok") throw new Error(found.reason);
      const { safe, edits } = await previewRenameInSnapshot(snapshot, {
        root,
        handle: symbolId(found.definition),
        newName,
      });
      expect(safe).toBe(true);
      const after: Record<string, string> = { ...before };
      for (const { file, range, newText } of [...edits].sort(
        (one, other) => other.range.start.index! - one.range.start.index!,
      )) {
        after[file] = after[file]!.slice(0, range.start.index) + newText + after[file]!.slice(range.end.index);
      }
      return after;
    };
    expect(await preview("Size", "Area")).toEqual(program("Area", "by"));
    expect(await preview("by", "times")).toEqual(program("Size", "times"));
  });

  it("refuses a new name for a property that JSON reads, and says where", async () => {
    await Promise.all(Object.keys(FILES).map(async (file) => await fsp.rm(at(file))));
    await write(
      "Order.cs",
      "public class Order { public Line Line { get; set; } }\npublic class Line { public int Fee { get; set; } }\n",
    );
    await write(
      "Read.cs",
      "using System.Text.Json;\nclass Read { Order Get(string text) => JsonSerializer.Deserialize<Order>(text); }\n",
    );
    const refusals = async (snapshot: AgentProjectSnapshot, file: string, line: number): Promise<string[]> => {
      const found = await goToDefinition(snapshot.index, await requestAt(root, { file, line, token: "Fee" }));
      if (found.status !== "ok") throw new Error(found.reason);
      const handle = symbolId(found.definition);
      const { safe, unsafeSites } = await previewRenameInSnapshot(snapshot, { root, handle, newName: "Total" });
      expect(safe).toBe(!unsafeSites.length);
      return unsafeSites.map(({ location, provenance }) => {
        return `${location.file}:${location.range.start.line} ${provenance.reason}`;
      });
    };
    expect(await refusals(await coldSnapshot(root), "Order.cs", 2)).toEqual([
      "Read.cs:1 The project finds members by their names here, as a serializer, a mapper or ASP.NET does.",
    ]);
    await fsp.rm(at("Read.cs"));
    expect(await refusals(await coldSnapshot(root), "Order.cs", 2)).toEqual([]);
  });

  it.each(["rust", "typescript"])("doubts what markup spells, with the engine %s", async (engine) => {
    vi.stubEnv("CODEGRAPH_ENGINE", engine);
    const lines = [
      "public class Box { void Save(int Click) { var Load = 1; } void Open(int Wide) { } public int Size { get; set; } }",
      "public class MarkAttribute { }",
      "public class TextExtension { }",
    ];
    await Promise.all(Object.keys(FILES).map(async (file) => await fsp.rm(at(file))));
    await write("Box.cs", `${lines.join("\n")}\n`);
    const doubted = async (): Promise<string[]> => {
      const index = await buildProjectIndex(root, COLD);
      const found: string[] = [];
      for (const [token, line] of [
        ["Save", 1],
        ["Click", 1],
        ["Load", 1],
        ["Open", 1],
        ["Wide", 1],
        ["Size", 1],
        ["MarkAttribute", 2],
        ["TextExtension", 3],
      ] as const) {
        const uses = await findReferences(index, await requestAt(root, { file: "Box.cs", line, token }));
        if (uses.status !== "ok") throw new Error(`${token}: ${uses.reason}`);
        const { state, affectedFiles } = uses.referenceCoverage;
        if (state === "partial") found.push(`${token} ${affectedFiles?.map((file) => path.basename(file)).join()}`);
      }
      return found;
    };
    expect(await doubted()).toEqual([]);
    await write("Page.razor", '@attribute [Mark]\n<Box Size="3" />\n<b @onclick="() => Save(Click: 1)">Load</b>\n');
    const inRazor = ["Save", "Click", "Size", "MarkAttribute"];
    expect(await doubted()).toEqual(inRazor.map((name) => `${name} Page.razor`));
    await fsp.rm(at("Page.razor"));
    await write("Page.xaml", '<Button Tapped="Save" Width="{Binding Size}" Content="{local:Text Load}" />\n');
    expect(await doubted()).toEqual(["Save", "Size", "TextExtension"].map((name) => `${name} Page.xaml`));
  });

  it.each([
    ["an import", '<Import Project="all.props" />', "Kit"],
    ["one that only some builds have", `<Import Condition="'$(X)' > '1'" Project="all.props" />`, "?Kit"],
    ["one that only a build can follow", '<Import Project="$(Root)\\all.props" />', "?"],
    ["one of many files", '<Import Project="build/*.props" />', "?"],
    ["one from outside of the project", '<Import Project="../../all.props" />', "?"],
    ["one of the SDK", '<Import Project="$(MSBuildToolsPath)\\Microsoft.CSharp.targets" />', ""],
    ["one of a missing file", '<Import Project="none.props" />', ""],
    ["items that a build works out", ITEM('Include="@(Names)"'), "?"],
    ["what a target adds", `<Target Name="A">${ITEM('Include="Kit"')}</Target>`, "?Kit"],
    ["what the project takes away", `<Import Project="all.props" />${ITEM('Remove="Kit"')}`, ""],
    ["what some builds take away", `<Import Project="all.props" />${ITEM('Remove="Kit" Condition="$(X)"')}`, "?Kit"],
    ["an alias", ITEM('Include="Kit.Box" Alias="Lamp"'), "Lamp=Kit.Box"],
  ])("reads %s in a project file", async (_name, inside, expected) => {
    await write("all.props", USING('Include="Kit"'));
    await write("App.csproj", `<?xml version="1.0"?>\n<Project>${inside}</Project>\n`);
    const [project] = await readCsharpManifests(root, [at("src/Main.cs")], undefined, readManifestTexts);
    expect(project).toEqual({ path: at(".csproj"), text: expected });
  });

  it("reads the nearest build props and targets independently in SDK import order", async () => {
    await write("Directory.Build.props", USING('Include="One;Two"'));
    await write("Directory.Build.targets", USING('Include="Outer"'));
    await write("Directory.Packages.props", USING('Include="Packages"'));
    await write("src/Directory.Build.targets", USING('Remove="Three"'));
    await write("src/App.csproj", `<Project>${ITEM('Remove="One"')}${ITEM('Include="Three"')}</Project>`);
    const [project] = await readCsharpManifests(root, [at("src/Main.cs")], undefined, readManifestTexts);
    expect(project).toEqual({ path: at("src/.csproj"), text: "Two" });
  });

  it("at most doubles manifest path work when projects under shared props double", async () => {
    await write("Directory.Build.props", '<Project><Import Project="shared.props" /></Project>');
    await write("shared.props", USING('Include="Kit"'));
    const folders = Array.from({ length: 80 }, (_, n) => `group/app${n}`);
    for (const folder of folders) {
      await write(`${folder}/App.csproj`, "<Project />");
      await write(`${folder}/Directory.Build.targets`, USING('Include="Tools"'));
    }
    const sources = folders.map((folder) => at(`${folder}/Main.cs`));
    const read = vi.fn(readManifestTexts);
    const realpath = vi.spyOn(realpathSync, "native");
    const dirname = vi.spyOn(path, "dirname");
    try {
      const work: number[] = [];
      for (const size of [40, 80]) {
        read.mockClear();
        dirname.mockClear();
        const entries = await readCsharpManifests(root, sources.slice(0, size), undefined, read);
        const steps = dirname.mock.calls.length;
        expect(entries).toHaveLength(size);
        expect(entries.every(({ text }) => text === "Kit\nTools")).toBe(true);
        expect(read.mock.calls.filter(([[file]]) => file === at("shared.props"))).toHaveLength(1);
        work.push(steps);
      }
      expect(realpath).not.toHaveBeenCalled();
      expect(work[1]).toBeLessThanOrEqual(2 * work[0]!);
    } finally {
      dirname.mockRestore();
      realpath.mockRestore();
    }
  });

  it("gives after each change what a build without a memory gives", async () => {
    const engineHistory: EngineHistory = { newest: undefined };
    const said = async (index: ProjectIndex): Promise<string[]> =>
      await everything(root, index, await buildSymbolGraphDetailed(index, { logLevel: "silent" }));
    const steps: [string, () => Promise<void>][] = [
      ["nothing", async () => {}],
      ["another using", async () => await write("src/Main.cs", `using Light;\nnamespace App;\n${MAIN}`)],
      ["a using for all files", async () => await write("src/Usings.cs", "global using Tools;\n")],
      [
        "a second part of a type",
        async () => await write("src/More.cs", "namespace App;\npartial class Part { public class Inner { } }\n"),
      ],
      ["a namespace without a file", async () => await fsp.rm(at("tools/Saw.cs"))],
      ["another file for it", async () => await write("lib/Saw.cs", "namespace Tools { public class Saw { } }\n")],
      ["another project file", async () => await write("App.csproj", USING('Include="Light"'))],
      ["what all projects use", async () => await write("Directory.Build.props", USING('Include="Kit"'))],
      ["what the targets take away", async () => await write("Directory.Build.targets", USING('Remove="Kit"'))],
      ["no using for all files", async () => await fsp.rm(at("src/Usings.cs"))],
      [
        "a file that the project imports",
        async () => {
          await write("build/all.props", USING('Include="Tools"'));
          await write("App.csproj", '<Project><Import Project="build/all.props" /></Project>\n');
        },
      ],
      ["another text of that file", async () => await write("build/all.props", USING('Include="Other"'))],
      [
        "a type of two builds",
        async () => await write("kit/Box.cs", "namespace Kit;\n#if NET\nclass Box { }\n#endif\n"),
      ],
      ["one part of a type", async () => await fsp.rm(at("src/Part.cs"))],
      ["markup", async () => await write("Page.razor", "<Main />\n")],
      ["no project file", async () => await fsp.rm(at("App.csproj"))],
    ];
    let last: string[] = [];
    for (const [name, change] of steps) {
      await change();
      const fresh = await said(await buildProjectIndex(root, COLD));
      const kept = await buildDiscoveredProjectIndex(root, BUILD, { engineHistory });
      expect(await said(kept), `memory, ${name}`).toEqual(fresh);
      for (const visit of ["disk", "opened again"]) {
        const index = await buildProjectIndexIncremental(root, { ...BUILD, cache: "disk" });
        expect(await said(index), `${visit}, ${name}`).toEqual(fresh);
      }
      expect(fresh, name).not.toEqual(last);
      last = fresh;
    }
  });
});
