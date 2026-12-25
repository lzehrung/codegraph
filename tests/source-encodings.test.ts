import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildProjectIndex, findReferences, goToDefinition } from "../src/index.js";
import { mkTmpDir } from "./helpers/filesystem.js";

// Each file has a two-byte and a surrogate-pair character before the name on its line, and spells the name in passing.
const note = "/* \u00e9\u{1f600} target */ ";
const text = '"\u00e9\u{1f600} target"';
const projects: Record<string, [declaring: string, using: string, files: Record<string, string>]> = {
  typescript: [
    "lib.ts",
    "use.ts",
    {
      "lib.ts": `${note}export function target() {}\n`,
      "use.ts": `import * as lib from "./lib";\n${note}lib.target();\n`,
    },
  ],
  vue: [
    "lib.ts",
    "Use.vue",
    {
      "lib.ts": `${note}export function target() {}\n`,
      "Use.vue": `<template><p>\u00e9\u{1f600}</p></template>\n<script setup lang="ts">\nimport * as lib from "./lib";\n${note}lib.target();\n</script>\n`,
    },
  ],
  python: [
    "lib.py",
    "use.py",
    { "lib.py": `label = ${text}; target = 1\n`, "use.py": `import lib\nlabel = ${text}; print(lib.target)\n` },
  ],
  csharp: [
    "Lib.cs",
    "Use.cs",
    {
      "Lib.cs": `namespace N;\npublic static class Lib { ${note}public static void target() {} }\n`,
      "Use.cs": `namespace N;\npublic class Use { void Run() { ${note}Lib.target(); } }\n`,
    },
  ],
  java: [
    "p/Lib.java",
    "p/Use.java",
    {
      "p/Lib.java": `package p;\npublic class Lib { ${note}public static void target() {} }\n`,
      "p/Use.java": `package p;\nclass Use { void run() { ${note}Lib.target(); } }\n`,
    },
  ],
  kotlin: [
    "Lib.kt",
    "Use.kt",
    { "Lib.kt": `package p\n${note}fun target() {}\n`, "Use.kt": `package p\nfun run() { ${note}target() }\n` },
  ],
  go: [
    "lib.go",
    "use.go",
    {
      "go.mod": "module example.com/p\n",
      "lib.go": `package p\n\n${note}func target() {}\n`,
      "use.go": `package p\n\nfunc run() { ${note}target() }\n`,
    },
  ],
  rust: [
    "src/helper.rs",
    "src/main.rs",
    {
      "Cargo.toml": '[package]\nname = "p"\nversion = "0.1.0"\n',
      "src/helper.rs": `${note}pub fn target() {}\n`,
      "src/main.rs": `mod helper;\nfn main() { ${note}helper::target(); }\n`,
    },
  ],
  c: [
    "lib.h",
    "use.c",
    { "lib.h": `${note}void target(void);\n`, "use.c": `#include "lib.h"\nvoid run(void) { ${note}target(); }\n` },
  ],
  cpp: [
    "lib.hpp",
    "use.cpp",
    {
      "lib.hpp": `${note}inline void target() {}\n`,
      "use.cpp": `#include "lib.hpp"\nvoid run() { ${note}target(); }\n`,
    },
  ],
  swift: [
    "Lib.swift",
    "Use.swift",
    { "Lib.swift": `${note}func target() {}\n`, "Use.swift": `func run() { ${note}target() }\n` },
  ],
  ruby: [
    "lib.rb",
    "use.rb",
    {
      "lib.rb": `label = ${text}; def target; end\n`,
      "use.rb": `require_relative "lib"\nlabel = ${text}; target()\n`,
    },
  ],
  zig: [
    "lib.zig",
    "use.zig",
    {
      "lib.zig": `const label = ${text}; pub fn target() void {}\n`,
      "use.zig": `const lib = @import("lib.zig");\npub fn run() void { const label = ${text}; _ = label; lib.target(); }\n`,
    },
  ],
  php: [
    "lib.php",
    "use.php",
    { "lib.php": `<?php ${note}function target() {}\n`, "use.php": `<?php require "lib.php";\n${note}target();\n` },
  ],
  scss: [
    "_lib.scss",
    "use.scss",
    {
      "_lib.scss": `${note}@mixin target { color: red; }\n`,
      "use.scss": `@use "lib";\n${note}.a { @include lib.target; }\n`,
    },
  ],
  terraform: [
    "lib.tf",
    "use.tf",
    { "lib.tf": `${note}variable "target" {}\n`, "use.tf": `${note}output "x" { value = var.target }\n` },
  ],
};
const encodings: Record<string, (source: string) => string> = {
  LF: (source) => source,
  CRLF: (source) => source.replaceAll("\n", "\r\n"),
  "a byte order mark": (source) => `\ufeff${source}`,
};

function position(source: string, index: number) {
  const before = source.slice(0, index);
  return { line: before.split("\n").length, column: index - before.lastIndexOf("\n"), index };
}

describe.each(Object.entries(encodings))("positions after non-ASCII text with %s", (_, encode) => {
  it.each(Object.entries(projects))("%s", async (_language, [declaring, using, files]) => {
    const root = await mkTmpDir("cg-encodings-");
    for (const [name, source] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), encode(source));
    }
    function site(name: string, isMention = false) {
      const source = encode(files[name]);
      const start = isMention ? source.indexOf("target") : source.lastIndexOf("target");
      return {
        file: path.join(root, name),
        range: { start: position(source, start), end: position(source, start + "target".length) },
      };
    }
    const sites = [site(declaring), site(using)];
    const spelled = ({ file, range }: { file: string; range: object }) => ({ file: path.resolve(file), range });
    const index = await buildProjectIndex(root, { cache: "off", threads: 1 });

    const [, use] = sites;
    const found = await goToDefinition(index, { file: use.file, ...use.range.start });
    if (found.status !== "ok") throw new Error(found.reason);
    expect(spelled(found.definition)).toEqual(sites[0]);

    const mention = site(using, true);
    const other = await goToDefinition(index, { file: mention.file, ...mention.range.start });
    expect(other).not.toMatchObject({ definition: { localName: "target" } });

    const uses = await findReferences(index, { def: found.definition });
    if (uses.status !== "ok") throw new Error(uses.reason);
    expect(uses.references).toHaveLength(sites.length);
    expect(uses.references.map(spelled)).toEqual(expect.arrayContaining(sites));
  });
});
