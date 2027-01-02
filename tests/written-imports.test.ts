/**
 * What the library functions for one text say about its imports: in the form in which the text writes them, each with the
 * target that the project around it gives.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectModuleSpecifiersFromSource } from "../src/graphs.js";
import { collectImportsForFile } from "../src/index.js";
import type { ImportBinding } from "../src/indexer/types.js";
import { supportById } from "../src/languages.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  await roots.cleanup();
});

type Row = { language: string; source: string; lists: object[] };

const LISTED: Record<string, Row> = {
  "what Rust tests need is left out, and a path attribute counts from the start of its item": {
    language: "rust",
    source: [
      "// \u00e9 \u2603",
      "use crate::shared::Real;",
      "#[cfg(test)]",
      "mod tests {",
      "    use crate::fixtures::Fixture;",
      "}",
      '#[path = "custom.rs"]',
      "mod external;",
      "",
    ].join("\n"),
    lists: [
      { spec: "crate::shared", raw: "crate::shared::Real" },
      { spec: "external", pathAttribute: "custom.rs", statementStartIndex: 115 },
    ],
  },
  "a group of Rust is one import for each module in it": {
    language: "rust",
    source: "extern crate serde as s;\nuse std::{self, io::{Read as R, Write}, fmt::*};\nmod a { use super::kit; }\n",
    lists: [
      { spec: "serde" },
      { spec: "std", statementStartIndex: 25 },
      { spec: "std::io" },
      { spec: "std::fmt::*" },
      { spec: "a" },
      { spec: "super", raw: "super::kit", statementStartIndex: 82 },
    ],
  },
  "C headers of Zig stand behind the name of the call": {
    language: "zig",
    source:
      'const c = @cImport({ @cInclude("header.h"); });\nconst Box = @import("kit.zig").Box; // @import("no.zig")\n',
    lists: [{ spec: "@cImport" }, { spec: "kit.zig" }],
  },
  "a static member of Java is found through its type": {
    language: "java",
    source: "package p;\nimport static a.B.c;\nimport static a.B.*;\nimport a.*;\nimport a.D;\nclass X {}\n",
    lists: [{ spec: "a.B", raw: "a.B.c" }, { spec: "a.B" }, { spec: "a", jvmPackageWildcard: true }, { spec: "a.D" }],
  },
  "a name of Kotlin keeps its own path beside an alias": {
    language: "kotlin",
    source: "package p\nimport a.b.C as D\nimport a.*\nval text: String = D()\n",
    lists: [{ spec: "a.b.C" }, { spec: "a", jvmPackageWildcard: true }],
  },
  "each directive of C# counts, also inside of a namespace and for what the file declares itself": {
    language: "csharp",
    source: [
      "extern alias Old;",
      "global using System.Text;",
      "using Rows = System.Collections.Generic.List<int>;",
      "namespace Kit { using static Kit.Box; using Lid = global::Kit.Box; class Box { } }",
      "",
    ].join("\n"),
    lists: [{ spec: "System.Text" }, { spec: "Kit.Box" }, { spec: "global::Kit.Box" }],
  },
};

function localOf(each: ImportBinding): string {
  if (each.kind === "star") return "*";
  return each.kind === "namespace" ? each.localNS : each.local;
}

const shown = (root: string, imports: readonly ImportBinding[]): unknown[] =>
  imports.map((each) => {
    const target = typeof each.resolved === "string" ? path.relative(root, each.resolved) : each.resolved;
    const isAlias = "explicitAlias" in each && each.explicitAlias;
    return [each.kind, localOf(each), each.from, target, ...(isAlias ? ["alias"] : [])];
  });

/** What the first of these files imports. */
async function importsOf(files: Record<string, string>): Promise<unknown[]> {
  const root = await roots.create("cg-written-imports-");
  for (const [name, text] of Object.entries(files)) await fsp.writeFile(path.join(root, name), text);
  return shown(root, await collectImportsForFile(path.join(root, Object.keys(files)[0]!), root));
}

describe("the imports of one text", () => {
  it.each(Object.entries(LISTED))("%s", (_rule, { language, source, lists }) => {
    expect(collectModuleSpecifiersFromSource(supportById(language)!, source)).toEqual(lists);
  });

  it("says that a name of Kotlin is an alias, also if it is spelled like the imported one", async () => {
    const main = "package app\nimport kit.Box as Lid\nimport kit.Box as Box\nimport kit.Box\nimport java.io.File\n";
    expect(await importsOf({ "Main.kt": main, "Box.kt": "package kit\nclass Box\n" })).toEqual([
      ["named", "Lid", "kit.Box", "Box.kt", "alias"],
      ["named", "Box", "kit.Box", "Box.kt", "alias"],
      ["named", "Box", "kit.Box", "Box.kt"],
      ["named", "File", "java.io.File", { external: "java.io.File" }],
    ]);
  });

  it("lists nothing that nobody wrote", async () => {
    const files = { "A.java": "package kit;\nclass A { B b; String s; }\n", "B.java": "package kit;\nclass B { }\n" };
    expect(await importsOf(files)).toEqual([]);
  });

  it("leads each `::*` of Rust to the file of its module or type, also in code for tests", async () => {
    const main = [
      "mod kit;",
      "enum Own { A }",
      "use self::Own::*;",
      "use crate::kit::{*, Shape::*};",
      "use gone::*;",
      "pub mod inner { use super::kit::Shape as Form; }",
      "#[cfg(test)]",
      "mod tests { use super::*; }",
      "",
    ].join("\n");
    expect(await importsOf({ "lib.rs": main, "kit.rs": "pub enum Shape { Round }\n" })).toEqual([
      ["namespace", "kit", "kit", "kit.rs"],
      ["star", "*", "self::Own::*", "lib.rs"],
      ["star", "*", "crate::kit::*", "kit.rs"],
      ["star", "*", "crate::kit::Shape::*", "kit.rs"],
      ["star", "*", "gone::*", { external: "gone::*" }],
      ["namespace", "inner", "inner", { external: "inner" }],
      ["named", "Form", "super::kit", "kit.rs", "alias"],
      ["star", "*", "super::*", "lib.rs"],
    ]);
  });

  it("finds the header of a C include, and none of the system", async () => {
    const main = '#include "kit.h"\n#include <stdio.h>\nint main(void) { return kit(); }\n';
    expect(await importsOf({ "main.c": main, "kit.h": "int kit(void);\n" })).toEqual([
      ["star", "*", "kit.h", "kit.h"],
      ["star", "*", "<stdio.h>", { external: "<stdio.h>" }],
    ]);
  });

  it("gives the headers of Zig no file, and a member the file of its module", async () => {
    const main = 'const c = @cImport({});\nconst kit = @import("kit.zig");\nconst Box = @import("kit.zig").Box;\n';
    expect(await importsOf({ "main.zig": main, "kit.zig": "pub const Box = struct {};\n" })).toEqual([
      ["namespace", "c", "@cImport", { external: "@cImport" }],
      ["namespace", "kit", "kit.zig", "kit.zig"],
      ["named", "Box", "kit.zig", "kit.zig", "alias"],
    ]);
  });

  it("tells an alias of a C# namespace from one of a type, and finds the file of a directive that nothing uses", async () => {
    const main = [
      "using Far = Some.Kit;",
      "using One = Some.Kit.Box;",
      "using Mode = Some.Kit.Mode;",
      "using static Some.Kit.Box;",
      "using Some.Kit;",
      "using System.Text;",
      "class Use { }",
      "",
    ].join("\n");
    const kit = "namespace Some.Kit { public class Box { } public enum Mode { On } }\n";
    expect(await importsOf({ "Use.cs": main, "Kit.cs": kit })).toEqual([
      ["namespace", "Far", "Some.Kit", "Kit.cs"],
      ["named", "One", "Some.Kit.Box", "Kit.cs", "alias"],
      ["named", "Mode", "Some.Kit.Mode", "Kit.cs", "alias"],
      ["star", "*", "Some.Kit.Box", "Kit.cs"],
      ["star", "*", "Some.Kit", "Kit.cs"],
      ["star", "*", "System.Text", { external: "System.Text" }],
    ]);
  });

  it("gives a C# alias of a namespace and a static directive a file only if no other file adds to the target", async () => {
    const main = "using @Far = Some.Kit;\nusing static Some.Kit.Box;\nusing Some.Kit;\nclass Use { }\n";
    const part = "namespace Some.Kit { public static partial class Box { } }\n";
    expect(await importsOf({ "Use.cs": main, "A.cs": part, "B.cs": part })).toEqual([
      ["namespace", "Far", "Some.Kit", undefined],
      ["star", "*", "Some.Kit.Box", { external: "Some.Kit.Box" }],
      ["star", "*", "Some.Kit", "A.cs"],
    ]);
  });
});
