import { describe, it, expect } from "vitest";
import path from "node:path";
import fsp from "node:fs/promises";
import { mkTmpDir } from "./helpers/filesystem.js";

import { collectGraph, collectImportsForFile } from "../src/index.js";
import { resolveGoImportPath } from "../src/util.js";
import { normalizePath } from "../src/util/paths.js";

describe("go.work multi-module import resolution", () => {
  it("resolves imports across modules listed in go.work", async () => {
    const root = await mkTmpDir("dg-go-work-");
    const appDir = path.join(root, "app");
    const libDir = path.join(root, "lib");

    await fsp.mkdir(path.join(appDir, "cmd"), { recursive: true });
    await fsp.mkdir(path.join(libDir, "pkg", "greet"), { recursive: true });

    await fsp.writeFile(
      path.join(root, "go.work"),
      ["go 1.22", "", "use (", "  ./app", "  ./lib", ")", ""].join("\n"),
      "utf8",
    );

    await fsp.writeFile(path.join(appDir, "go.mod"), ["module example.com/app", "", "go 1.22", ""].join("\n"), "utf8");

    await fsp.writeFile(path.join(libDir, "go.mod"), ["module example.com/lib", "", "go 1.22", ""].join("\n"), "utf8");

    const mainFile = path.join(appDir, "cmd", "main.go");
    await fsp.writeFile(
      mainFile,
      ["package main", "", 'import "example.com/lib/pkg/greet"', "", "func main() { greet.Hello() }", ""].join("\n"),
      "utf8",
    );

    const greetFile = path.join(libDir, "pkg", "greet", "greet.go");
    await fsp.writeFile(greetFile, ["package greet", "", "func Hello() {}", ""].join("\n"), "utf8");

    const resolved = await resolveGoImportPath(root, mainFile, "example.com/lib/pkg/greet");
    expect(resolved).toBe(greetFile);
  });

  it("follows a go.work switch and a module rename on repeated lookups in one process", async () => {
    const root = await mkTmpDir("dg-go-work-fresh-");
    const write = async (relative: string, text: string): Promise<void> => {
      await fsp.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
      await fsp.writeFile(path.join(root, relative), text, "utf8");
    };
    const goMod = (module: string): string => `module ${module}\n\ngo 1.22\n`;
    const workspace = (member: string): string => `go 1.22\n\nuse (\n\t./app\n\t./${member}\n)\n`;
    await write("ws/go.work", workspace("alpha"));
    await write("ws/app/go.mod", goMod("example.com/app"));
    await write("ws/app/main.go", 'package main\n\nimport "example.com/lib/calc"\n\nfunc main() { calc.Add() }\n');
    for (const member of ["alpha", "bravo"]) {
      await write(`ws/${member}/go.mod`, goMod("example.com/lib"));
      await write(`ws/${member}/calc/add.go`, "package calc\n\nfunc Add() {}\n");
    }
    const main = path.join(root, "ws/app/main.go");
    const spec = "example.com/lib/calc";
    const target = (resolved: string | null | undefined): string =>
      typeof resolved === "string" ? normalizePath(path.relative(root, resolved)) : "unresolved";
    // Each consumer reads the workspace as it is now: nothing of an earlier lookup stays behind.
    const targets = async () => ({
      direct: target(await resolveGoImportPath(root, main, spec)),
      imports: (await collectImportsForFile(main, root)).map((binding) =>
        target(typeof binding.resolved === "string" ? binding.resolved : null),
      ),
      graph: (await collectGraph(root, [main])).edges
        .filter((edge) => edge.raw === spec)
        .map((edge) => target(edge.to.type === "file" ? edge.to.path : null)),
    });
    const alpha = "ws/alpha/calc/add.go";
    const bravo = "ws/bravo/calc/add.go";
    expect(await targets()).toEqual({ direct: alpha, imports: [alpha], graph: [alpha] });
    await write("ws/go.work", workspace("bravo"));
    expect(await targets()).toEqual({ direct: bravo, imports: [bravo], graph: [bravo] });
    await write("ws/bravo/go.mod", goMod("example.com/renamed"));
    expect(await targets()).toEqual({ direct: "unresolved", imports: ["unresolved"], graph: ["unresolved"] });
  });
});
