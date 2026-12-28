/**
 * C# in the Rust engine, which only tests and the judge of the answers can turn on. The rules for names have their tests in
 * `engine/tests/csharp.rs`. Here stands what a build does with them: the switch, project files, markup, and what is kept.
 */
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { engineViewOf, type EngineHistory } from "../src/engine/view.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  type BuildOptions,
  type ProjectIndex,
} from "../src/index.js";
import { buildDiscoveredProjectIndex } from "../src/indexer/build-index.js";
import { readCsharpManifests } from "../src/util/csharp-project-usings.js";
import { normalizePath } from "../src/util/paths.js";
import { everything } from "./helpers/engine-answers.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { requestAt } from "./helpers/warm-builds.js";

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
  vi.stubEnv("CODEGRAPH_RUST_CSHARP", "1");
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
  it("stays with the TypeScript engine until somebody turns it on", async () => {
    const isRead = async (): Promise<boolean> => !!engineViewOf(await buildProjectIndex(root, COLD))?.numbers.size;
    expect(await isRead()).toBe(true);
    vi.stubEnv("CODEGRAPH_RUST_CSHARP", "");
    expect(await isRead()).toBe(false);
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
    // For the TypeScript engine a parameter is as local as a variable.
    const inRazor = ["Save", ...(engine === "rust" ? ["Click"] : []), "Size", "MarkAttribute"];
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
    const read = async (files: string[]): Promise<{ path: string; text: string }[]> => {
      const known = files.filter((file) => existsSync(file));
      return await Promise.all(known.map(async (file) => ({ path: file, text: await fsp.readFile(file, "utf8") })));
    };
    const [project] = await readCsharpManifests(root, [at("src/Main.cs")], undefined, read);
    expect(project).toEqual({ path: at(".csproj"), text: expected });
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
