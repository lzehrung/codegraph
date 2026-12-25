import { normalizeLinkSpecifier } from "../src/document-links/shared.js";
import { addedResolutionStems, externalSpecifierMatchesAddedStem } from "../src/indexer/incremental-plan.js";
import { stripSpecifierFragmentAndQuery } from "../src/util/specifiers.js";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useTypeScriptEngine } from "./helpers/engine.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import {
  WARM_BUILDS,
  definitionLocation,
  edges,
  moveFile,
  warmMatchingCold,
  writeFiles,
  type CheckedBuild,
  type WarmBuild,
} from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  await roots.cleanup();
});

describe("warm builds re-resolve an import of a directory by dots like a cold build", () => {
  const HELPER = "export const helper = 1;\n";
  /** Each spelling of the directory `src/helper` from a file inside it, below it, and two levels below it. */
  const IMPORTERS: Record<string, { specifier: string; text: string }> = {
    "src/helper/index.test.ts": { specifier: ".", text: 'import { helper } from ".";\nexport const a = helper;\n' },
    "src/helper/stream.ts": { specifier: "./", text: 'import { helper } from "./";\nexport const s = helper;\n' },
    "src/helper/sub/leaf.ts": { specifier: "..", text: 'import { helper } from "..";\nexport const l = helper;\n' },
    "src/helper/sub/deeper/leaf.ts": {
      specifier: "../..",
      text: 'import { helper } from "../..";\nexport const d = helper;\n',
    },
  };
  const FILES: Record<string, string> = {
    ...Object.fromEntries(Object.entries(IMPORTERS).map(([file, { text }]) => [file, text])),
    // The same dots name another directory here, whose own `index.ts` stays.
    "src/other/index.ts": "export const other = 1;\n",
    "src/other/index.test.ts": 'import { other } from ".";\nexport const o = other;\n',
    "src/unrelated.ts": "export const unrelated = 1;\n",
  };

  /** What each importer sees of `src/helper/<index>`: its `helper` export, or an external specifier. */
  async function expectHelper(checked: CheckedBuild, root: string, index: string | undefined): Promise<void> {
    const graph = edges(checked.index, root);
    for (const [file, { specifier }] of Object.entries(IMPORTERS)) {
      const found = await definitionLocation(checked, root, { file, line: 1, token: "helper" });
      expect(found, file).toBe(index ? `src/helper/${index}:1` : undefined);
      expect(graph, file).toContain(`${file} -> ${index ? `src/helper/${index}` : `external:${specifier}`}`);
    }
    expect(graph).toContain("src/other/index.test.ts -> src/other/index.ts");
  }

  it.each(WARM_BUILDS)("binds the directory again once its `index.ts` is restored ($name)", async (warm) => {
    useTypeScriptEngine("parsed files");
    const root = await roots.create("cg-dot-specifier-restore-");
    await writeFiles(root, { ...FILES, "src/helper/index.ts": HELPER });
    let checked = await warmMatchingCold(warm, root);
    await expectHelper(checked, root, "index.ts");

    await fsp.rm(path.join(root, "src/helper/index.ts"));
    checked = await warmMatchingCold(warm, root);
    await expectHelper(checked, root, undefined);
    // A build with nothing changed shows what every build extracts in this mode.
    const unchanged = (await warmMatchingCold(warm, root)).extracted;

    await writeFiles(root, { "src/helper/index.ts": HELPER });
    checked = await warmMatchingCold(warm, root);
    await expectHelper(checked, root, "index.ts");
    // `index.ts` and the four importers of the directory; `src/other` imports its own directory and stays cached.
    expect(checked.extracted).toBe(unchanged + 1 + Object.keys(IMPORTERS).length);

    await moveFile(root, "src/helper/index.ts", "src/helper/main.ts");
    checked = await warmMatchingCold(warm, root);
    await expectHelper(checked, root, undefined);
    await moveFile(root, "src/helper/main.ts", "src/helper/index.ts");
    checked = await warmMatchingCold(warm, root);
    await expectHelper(checked, root, "index.ts");
  });

  it.each(WARM_BUILDS)(
    "binds an `index.ts` added after the importers, and a file of another kind ($name)",
    async (warm) => {
      const root = await roots.create("cg-dot-specifier-add-");
      await writeFiles(root, FILES);
      let checked = await warmMatchingCold(warm, root);
      await expectHelper(checked, root, undefined);
      const unchanged = (await warmMatchingCold(warm, root)).extracted;

      // A file no importer can take for its directory is extracted alone.
      await writeFiles(root, { "src/helper/util.ts": HELPER });
      checked = await warmMatchingCold(warm, root);
      await expectHelper(checked, root, undefined);
      expect(checked.extracted).toBe(unchanged + 1);

      await writeFiles(root, { "src/helper/index.ts": HELPER });
      checked = await warmMatchingCold(warm, root);
      await expectHelper(checked, root, "index.ts");

      // An `index.tsx` beside it ranks after `index.ts`, so the directory still binds `index.ts`.
      await writeFiles(root, { "src/helper/index.tsx": HELPER });
      checked = await warmMatchingCold(warm, root);
      await expectHelper(checked, root, "index.ts");
    },
  );

  it.each(WARM_BUILDS)("extracts a manifest and an initializer in the directory alone ($name)", async (warm) => {
    const root = await roots.create("cg-dot-specifier-manifest-");
    await writeFiles(root, { ...FILES, "src/helper/index.ts": HELPER });
    let checked = await warmMatchingCold(warm, root);
    await expectHelper(checked, root, "index.ts");
    const unchanged = (await warmMatchingCold(warm, root)).extracted;

    // A cold build resolves the dots to `index.ts`, never to a manifest, a Python initializer, or a Rust module file.
    await writeFiles(root, {
      "src/helper/package.json": '{ "name": "helper" }\n',
      "src/helper/__init__.py": "VALUE = 1\n",
      "src/helper/mod.rs": "pub fn helper() {}\n",
    });
    checked = await warmMatchingCold(warm, root);
    await expectHelper(checked, root, "index.ts");
    expect(checked.extracted).toBe(unchanged + 3);

    // A memory cache never holds the JSON file, so every later build counts it as added again. Such a build extracts
    // that file at most, and leaves the importers of the directory cached.
    checked = await warmMatchingCold(warm, root);
    expect(checked.extracted).toBeLessThanOrEqual(unchanged + 1);
  });
});

type Spelled = { name: string; importer: string; text: string; specifier: string; target: string; other: string };

/**
 * The importer binds `target` once it is added, deleted, restored, and renamed back, and a file named `other` leaves
 * it cached. Each warm build equals a cold build after every step.
 */
async function expectBindsLikeCold(warm: WarmBuild, spelled: Spelled): Promise<void> {
  const root = await roots.create("cg-file-name-specifier-");
  await writeFiles(root, { [spelled.importer]: spelled.text });
  const expectEdge = (checked: CheckedBuild, present: boolean): void => {
    const toTarget = edges(checked.index, root).includes(`${spelled.importer} -> ${spelled.target}`);
    expect(toTarget, spelled.specifier).toBe(present);
  };
  let checked = await warmMatchingCold(warm, root);
  expectEdge(checked, false);
  // A build with nothing changed shows what every build extracts in this mode.
  const unchanged = (await warmMatchingCold(warm, root)).extracted;

  // A file of the same kind with another name leaves the importer cached.
  await writeFiles(root, { [spelled.other]: "x\n" });
  checked = await warmMatchingCold(warm, root);
  expectEdge(checked, false);
  expect(checked.extracted).toBe(unchanged + 1);

  await writeFiles(root, { [spelled.target]: "y\n" });
  checked = await warmMatchingCold(warm, root);
  expectEdge(checked, true);

  await fsp.rm(path.join(root, spelled.target));
  checked = await warmMatchingCold(warm, root);
  expectEdge(checked, false);

  await writeFiles(root, { [spelled.target]: "y\n" });
  checked = await warmMatchingCold(warm, root);
  expectEdge(checked, true);

  await moveFile(root, spelled.target, `${spelled.target}.bak`);
  checked = await warmMatchingCold(warm, root);
  expectEdge(checked, false);
  await moveFile(root, `${spelled.target}.bak`, spelled.target);
  checked = await warmMatchingCold(warm, root);
  expectEdge(checked, true);
}

describe("warm builds re-resolve a specifier that spells a whole file name like a cold build", () => {
  const CASES: Spelled[] = [
    {
      name: "a Markdown link",
      importer: "README.md",
      text: "[guide](./docs/guide.md)\n",
      specifier: "./docs/guide.md",
      target: "docs/guide.md",
      other: "docs/other.md",
    },
    {
      name: "a Zig @import",
      importer: "main.zig",
      text: 'const foo = @import("foo.zig");\n\npub fn main() void { _ = foo; }\n',
      specifier: "foo.zig",
      target: "foo.zig",
      other: "bar.zig",
    },
    {
      name: "an Astro component import",
      importer: "src/pages/index.astro",
      text: '---\nimport Layout from "../layouts/Layout.astro";\n---\n<Layout />\n',
      specifier: "../layouts/Layout.astro",
      target: "src/layouts/Layout.astro",
      other: "src/layouts/Other.astro",
    },
    {
      name: "an MDX import",
      importer: "page.mdx",
      text: 'import Doc from "./doc.mdx"\n\n<Doc />\n',
      specifier: "./doc.mdx",
      target: "doc.mdx",
      other: "other.mdx",
    },
    {
      name: "an AsciiDoc include",
      importer: "index.adoc",
      text: "= Title\n\ninclude::part.adoc[]\n",
      specifier: "part.adoc",
      target: "part.adoc",
      other: "other.adoc",
    },
    {
      name: "a reStructuredText include",
      importer: "index.rst",
      text: "Title\n=====\n\n.. include:: part.rst\n",
      specifier: "part.rst",
      target: "part.rst",
      other: "other.rst",
    },
    {
      name: "a Markdown link with a fragment",
      importer: "README.md",
      text: "[intro](./docs/intro.md#install)\n",
      specifier: "./docs/intro.md#install",
      target: "docs/intro.md",
      other: "docs/other.md",
    },
    {
      name: "a Markdown link with a query",
      importer: "README.md",
      text: "[intro](./docs/intro.md?plain=1)\n",
      specifier: "./docs/intro.md?plain=1",
      target: "docs/intro.md",
      other: "docs/other.md",
    },
  ];

  describe.each(CASES)("$name", (spelled) => {
    it.each(WARM_BUILDS)("binds the file once it is added, deleted, restored, and renamed back ($name)", (warm) =>
      expectBindsLikeCold(warm, spelled),
    );
  });
});

describe("warm builds re-resolve a name with a # or a ?, and a directory link with a fragment, like a cold build", () => {
  const CASES: Spelled[] = [
    {
      name: "a TypeScript import of a file named with a #",
      importer: "main.ts",
      text: 'import { q } from "./q#1";\nexport const m = q;\n',
      specifier: "./q#1",
      target: "q#1.ts",
      other: "q#2.ts",
    },
    // A question mark is no character of a Windows file name.
    ...(process.platform === "win32"
      ? []
      : [
          {
            name: "a TypeScript import of a file named with a ?",
            importer: "main.ts",
            text: 'import { z } from "./z?raw";\nexport const m = z;\n',
            specifier: "./z?raw",
            target: "z?raw.ts",
            other: "z?other.ts",
          },
        ]),
    {
      name: "a Markdown link to a directory with a fragment",
      importer: "docs/guide.md",
      text: "[top](./#top)\n",
      specifier: "./#top",
      target: "docs/index.md",
      other: "docs/other.md",
    },
    {
      name: "a Markdown link to the parent directory with a fragment",
      importer: "docs/sub/page.md",
      text: "[top](../#top)\n",
      specifier: "../#top",
      target: "docs/index.md",
      other: "docs/other.md",
    },
    {
      name: "a Markdown link to a directory with a query",
      importer: "docs/guide.md",
      text: "[raw](./?raw)\n",
      specifier: "./?raw",
      target: "docs/index.md",
      other: "docs/other.md",
    },
  ];

  describe.each(CASES)("$name", (spelled) => {
    it.each(WARM_BUILDS)("binds the file once it is added, deleted, restored, and renamed back ($name)", (warm) =>
      expectBindsLikeCold(warm, spelled),
    );
  });
});

describe("added-file stems read a specifier like the resolver does", () => {
  it("drops a fragment and a query the way link normalization does, and keeps a URL whole", () => {
    const stems = addedResolutionStems(["/proj/docs/intro.md"]);
    for (const raw of [
      "./docs/intro.md#install",
      "./docs/intro.md?plain=1",
      "./docs/intro.md?x=1#top",
      "docs/intro.md#a",
    ]) {
      expect(normalizeLinkSpecifier(raw)?.spec, raw).toBe(stripSpecifierFragmentAndQuery(raw));
      expect(externalSpecifierMatchesAddedStem(raw, "markdown", stems), raw).toBe(true);
    }
    // A URL keeps its fragment and query, so it names no project file; another file's name still does not match.
    expect(externalSpecifierMatchesAddedStem("https://example.com/docs/intro.md#top", "markdown", stems)).toBe(false);
    expect(externalSpecifierMatchesAddedStem("./docs/other.md#top", "markdown", stems)).toBe(false);
  });

  it("matches the dots of a directory by its path, so a same-named directory elsewhere stays unmatched", () => {
    // `benchmarks/jsx/index.ts` is added; `src/jsx/children.test.ts` imports its own directory by dots.
    const stems = addedResolutionStems(["/proj/benchmarks/jsx/index.ts"]);
    const dots = (importer: string): boolean =>
      externalSpecifierMatchesAddedStem(".", "ts", stems, [], [], undefined, importer);
    expect(dots("/proj/src/jsx/children.test.ts")).toBe(false);
    expect(dots("/proj/benchmarks/jsx/a.test.ts")).toBe(true);
  });
});
