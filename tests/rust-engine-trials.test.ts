/**
 * Languages whose rules in the Rust engine are not written yet. Nobody gets them without a switch, and with it their files
 * stay without answers and leave those of other languages alone.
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
  type BuildOptions,
  type ProjectIndex,
} from "../src/index.js";
import { workspaceSymbols } from "../src/agent/workspace-symbols.js";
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
  "row.c": '#include "row.h"\nint width(void) { return 1; }\nint twice(void) { return width() * 2; }\n',
  "main.tf":
    'variable "region" {}\nlocals {\n  region = var.region\n}\nmodule "net" {\n  source = "./net"\n  region = local.region\n}\n' +
    'output "id" {\n  value = module.net.id\n}\n',
  "net/main.tf": 'variable "region" {}\nresource "box_net" "main" {\n  region = var.region\n}\n',
  "net/outputs.tf": 'output "id" {\n  value = box_net.main.id\n}\n',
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
  for (const name of ["CPP", "RUBY", "TERRAFORM"])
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
    const [ruby, cpp, go, terraform] = ["ruby", "cfamily", "go", "terraform"];
    const engines = async (trials: string, engine?: string): Promise<unknown> =>
      enginesOf(await build(trials, {}, engine));
    const today = { [ruby]: "typescript", [cpp]: "typescript", [terraform]: "typescript", [go]: "rust" };
    expect(await engines("")).toEqual(today);
    expect(await engines("RUBY")).toEqual({ ...today, [ruby]: "rust" });
    expect(await engines("CPP")).toEqual({ ...today, [cpp]: "rust" });
    expect(await engines("TERRAFORM")).toEqual({ ...today, [terraform]: "rust" });
    expect(await engines("CPP RUBY TERRAFORM", "typescript")).toMatchObject({ ...today, [go]: "rust" });
  });

  it("answers what its rules can prove, and changes no answer of the other languages", async () => {
    const [today, trial] = [await build(""), await build("CPP RUBY")];
    // Ruby finds constants, variables and the methods of an object that the code names. C and C++ have no rules yet.
    const asked = [
      ["use.rb", 2, "Box", "box.rb:1"],
      ["box.rb", 3, "size", "box.rb:2"],
      ["kit.cpp", 3, "size", "not_found"],
      ["row.c", 3, "width", "not_found"],
    ] as const;
    for (const [file, line, name, found] of asked) {
      expect(await targetOf(today, file, line, name), file).toMatch(/:\d+$/);
      expect(await targetOf(trial, file, line, name), file).toBe(found);
    }
    expect(namesIn(trial, "row.c")).toEqual([]);
    const graph = await buildSymbolGraphDetailed(trial);
    expect([...graph.nodes.values()].map(({ file }) => file)).not.toContain(at("row.c"));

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
    const region = trial.byFile.get(fileIdentityKey(at("main.tf")))!.locals[0]!;
    const uses = await findReferences(trial, { def: region });
    if (uses.status !== "ok") throw new Error(uses.reason);
    expect(uses.references.map(({ range }) => range.start.line)).toEqual([1, 3]);
    // Not every way to a name has a rule yet.
    expect(uses.referenceCoverage.state).toBe("partial");
    const { symbols } = await workspaceSymbols({ root, query: "region", buildOptions: BUILD });
    expect(symbols.map(({ name }) => name)).toEqual(["region", "region", "region"]);
  });

  it("neither takes nor leaves a stored index of the usual rules", async () => {
    const stored: BuildOptions = { cache: "disk" };
    for (const trials of ["", "CPP RUBY", "RUBY", "", "CPP RUBY"]) {
      const index = await build(trials, stored);
      // The Rust engine lists `@size` nowhere yet, and today's rules do not know it.
      expect(namesIn(index, "box.rb"), `Ruby with "${trials}"`).toContain("Box");
      expect(namesIn(index, "row.c").includes("width"), `C with "${trials}"`).toBe(!trials.includes("CPP"));
    }
    // A header can become C++ with an edit.
    await fsp.writeFile(at("row.h"), "class Row { public: int width(); };\n");
    expect(await targetOf(await build("CPP RUBY", stored), "row.c", 3, "width")).toBe("not_found");
    expect(await targetOf(await build("CPP RUBY", stored), "app.go", 5, "size")).toBe("app.go:3");
  });
});
