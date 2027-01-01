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
  referenceSummary,
  warmMatchingCold,
  writeFiles,
  type CheckedBuild,
} from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  await roots.cleanup();
});

const PARTIAL = "@mixin c-mixin { color: red; }\n$c-var: 1;\n";

/** Each way a stylesheet takes in the partial `_c.scss` by the URL `c`, and one file that reaches it through `@forward`. */
const C_IMPORTERS: Record<string, string> = {
  "use-star.scss": '@use "c" as *;\n.a { @include c-mixin; width: $c-var; }\n',
  "use-namespace.scss": '@use "c";\n.b { @include c.c-mixin; width: c.$c-var; }\n',
  "forward.scss": '@forward "c";\n',
  "via-forward.scss": '@use "forward";\n.d { @include forward.c-mixin; width: forward.$c-var; }\n',
  "import.scss": '@import "c";\n.e { @include c-mixin; width: $c-var; }\n',
};
/** The importers that name `c`, and the one that reaches it through `forward.scss`. */
const NAMES_C = ["use-star.scss", "use-namespace.scss", "forward.scss", "import.scss"];
const CONSUMERS = ["use-star.scss", "use-namespace.scss", "via-forward.scss", "import.scss"];

/**
 * What the importers see of the partial: its declarations when the URL `c` reaches `partial`, and nothing when it
 * reaches no file. Go-to-definition, the references to its mixin and variable, and the file graph are each checked
 * against a cold build by `definitionLocation`, `referenceSummary`, and `warmMatchingCold`.
 */
async function expectImporters(checked: CheckedBuild, root: string, partial: string | undefined): Promise<void> {
  const mixinAt = partial ? `${partial}:1` : undefined;
  const variableAt = partial ? `${partial}:2` : undefined;
  for (const file of CONSUMERS) {
    expect(await definitionLocation(checked, root, { file, line: 2, token: "c-mixin" }), file).toBe(mixinAt);
    expect(await definitionLocation(checked, root, { file, line: 2, token: "$c-var" }), file).toBe(variableAt);
  }
  const graph = edges(checked.index, root);
  for (const file of NAMES_C) expect(graph, file).toContain(`${file} -> ${partial ?? "external:c"}`);
  expect(graph).toContain("via-forward.scss -> forward.scss");
  if (!partial) return;
  const users = [partial, "import.scss", "use-namespace.scss", "use-star.scss", "via-forward.scss"].sort();
  const mixin = await referenceSummary(checked, root, { file: partial, line: 1, token: "c-mixin" });
  expect(mixin).toEqual({ coverage: "complete", files: users });
  const variable = await referenceSummary(checked, root, { file: partial, line: 2, token: "$c-var" });
  expect(variable).toEqual({ coverage: "complete", files: users });
}

describe("warm builds re-resolve importers of a Sass partial like a cold build", () => {
  it.each(WARM_BUILDS)(
    "binds @use, @forward, and @import of `c` again once `_c.scss` is restored or renamed back ($name)",
    async (warm) => {
      const root = await roots.create("cg-scss-partial-restore-");
      await writeFiles(root, { "_c.scss": PARTIAL, ...C_IMPORTERS });
      let checked = await warmMatchingCold(warm, root);
      await expectImporters(checked, root, "_c.scss");

      await fsp.rm(path.join(root, "_c.scss"));
      checked = await warmMatchingCold(warm, root);
      await expectImporters(checked, root, undefined);

      await writeFiles(root, { "_c.scss": PARTIAL });
      checked = await warmMatchingCold(warm, root);
      await expectImporters(checked, root, "_c.scss");

      // Another partial name is no file for `c`.
      await moveFile(root, "_c.scss", "_d.scss");
      checked = await warmMatchingCold(warm, root);
      await expectImporters(checked, root, undefined);

      await moveFile(root, "_d.scss", "_c.scss");
      checked = await warmMatchingCold(warm, root);
      await expectImporters(checked, root, "_c.scss");

      // An edit of the restored partial reaches every importer too.
      await writeFiles(root, { "_c.scss": `${PARTIAL}$more: 2;\n` });
      checked = await warmMatchingCold(warm, root);
      await expectImporters(checked, root, "_c.scss");
    },
  );

  it.each(WARM_BUILDS)("extracts only the stylesheets that name a partial when it is added ($name)", async (warm) => {
    useTypeScriptEngine("importers of an edit");
    const root = await roots.create("cg-scss-partial-add-");
    await writeFiles(root, {
      ...C_IMPORTERS,
      // These name `c` too, but no `_c.scss` can be their target: Less and a script never take a Sass partial.
      "other.less": '@import "c";\n.x { color: red; }\n',
      "script.ts": 'import "./c";\nexport const c = 1;\n',
      // An SCSS file that names another partial.
      "unrelated.scss": '@use "other-partial" as *;\n.u { color: blue; }\n',
      "_other-partial.scss": "$o: 1;\n",
    });
    let checked = await warmMatchingCold(warm, root);
    await expectImporters(checked, root, undefined);
    // A build with nothing changed shows what every build extracts in this mode.
    const unchanged = (await warmMatchingCold(warm, root)).extracted;

    await writeFiles(root, { "_c.scss": PARTIAL });
    checked = await warmMatchingCold(warm, root);
    await expectImporters(checked, root, "_c.scss");
    // `_c.scss` and the four stylesheets that name `c`; `via-forward.scss` and the others stay cached.
    expect(checked.extracted).toBe(unchanged + 1 + NAMES_C.length);

    await fsp.rm(path.join(root, "_c.scss"));
    checked = await warmMatchingCold(warm, root);
    await expectImporters(checked, root, undefined);
  });
});

describe("warm builds follow every spelling of a Sass partial's URL like a cold build", () => {
  const FORMS: Array<{ url: string; member: string; partial: string }> = [
    { url: "tokens", member: "$tone", partial: "styles/_tokens.scss" },
    { url: "./tokens", member: "$tone", partial: "styles/_tokens.scss" },
    { url: "tokens.scss", member: "$tone", partial: "styles/_tokens.scss" },
    { url: "_tokens", member: "$tone", partial: "styles/_tokens.scss" },
    { url: "sub/deep", member: "$deep", partial: "styles/sub/_deep.scss" },
    { url: "lib", member: "$lib", partial: "styles/lib/_index.scss" },
    { url: "lib/index", member: "$lib", partial: "styles/lib/_index.scss" },
    { url: "plain", member: "$plain", partial: "styles/plain/index.scss" },
  ];
  const PARTIALS: Record<string, string> = {
    "styles/_tokens.scss": "$tone: red;\n",
    "styles/sub/_deep.scss": "$deep: 1;\n",
    "styles/lib/_index.scss": "$lib: 1;\n",
    "styles/plain/index.scss": "$plain: 1;\n",
  };
  const uses = FORMS.map((form, index) => `@use "${form.url}" as u${index};\n`).join("");
  const rules = FORMS.map((form, index) => `.c${index} { c: u${index}.${form.member}; }\n`).join("");
  const MAIN = `${uses}${rules}`;
  const NESTED = '@use "../tokens" as t;\n@use "deep" as d;\n.t { c: t.$tone; }\n.d { c: d.$deep; }\n';

  /** The declaration each spelling reaches when only the partials in `present` exist. */
  async function expectForms(checked: CheckedBuild, root: string, present: readonly string[]): Promise<void> {
    for (const [index, form] of FORMS.entries()) {
      const site = { file: "styles/main.scss", line: FORMS.length + 1 + index, token: form.member };
      expect(await definitionLocation(checked, root, site), form.url).toBe(
        present.includes(form.partial) ? `${form.partial}:1` : undefined,
      );
    }
    const tokens = await definitionLocation(checked, root, { file: "styles/sub/nested.scss", line: 3, token: "$tone" });
    expect(tokens).toBe(present.includes("styles/_tokens.scss") ? "styles/_tokens.scss:1" : undefined);
    const deep = await definitionLocation(checked, root, { file: "styles/sub/nested.scss", line: 4, token: "$deep" });
    expect(deep).toBe(present.includes("styles/sub/_deep.scss") ? "styles/sub/_deep.scss:1" : undefined);
  }

  it.each(WARM_BUILDS)("rebinds each spelling as its partial is deleted and restored ($name)", async (warm) => {
    const root = await roots.create("cg-scss-partial-urls-");
    await writeFiles(root, { ...PARTIALS, "styles/main.scss": MAIN, "styles/sub/nested.scss": NESTED });
    const names = Object.keys(PARTIALS);
    let checked = await warmMatchingCold(warm, root);
    await expectForms(checked, root, names);

    for (const name of names) await fsp.rm(path.join(root, name));
    checked = await warmMatchingCold(warm, root);
    await expectForms(checked, root, []);

    // One partial at a time: each restore binds only the spellings that name it.
    const restored: string[] = [];
    for (const name of names) {
      await writeFiles(root, { [name]: PARTIALS[name]! });
      restored.push(name);
      checked = await warmMatchingCold(warm, root);
      await expectForms(checked, root, restored);
    }
  });

  it.each(WARM_BUILDS)(
    "binds a partial added after the importers, and again after a rename back ($name)",
    async (warm) => {
      const root = await roots.create("cg-scss-partial-urls-add-");
      await writeFiles(root, { "styles/main.scss": MAIN, "styles/sub/nested.scss": NESTED });
      let checked = await warmMatchingCold(warm, root);
      await expectForms(checked, root, []);

      const restored: string[] = [];
      for (const [name, text] of Object.entries(PARTIALS)) {
        await writeFiles(root, { [name]: text });
        restored.push(name);
        checked = await warmMatchingCold(warm, root);
        await expectForms(checked, root, restored);
      }

      // `plain/index.scss` to `plain/_index.scss`: the directory still reaches its index.
      await moveFile(root, "styles/plain/index.scss", "styles/plain/_index.scss");
      checked = await warmMatchingCold(warm, root);
      expect(await definitionLocation(checked, root, { file: "styles/main.scss", line: 16, token: "$plain" })).toBe(
        "styles/plain/_index.scss:1",
      );
      await moveFile(root, "styles/plain/_index.scss", "styles/plain/index.scss");
      checked = await warmMatchingCold(warm, root);
      await expectForms(checked, root, restored);
    },
  );
});

describe("warm builds follow a Sass directory index like a cold build", () => {
  const LIB = "$lib: 1;\n";
  const PLAIN = "$plain: 1;\n";
  // One URL per importer: an unresolved `@use ... as *` leaves every name of that file unproven.
  const IMPORTERS: Record<string, string> = {
    "use-lib.scss": '@use "lib" as *;\n.x { a: $lib; }\n',
    "use-plain.scss": '@use "plain" as *;\n.x { a: $plain; }\n',
    "import-lib.scss": '@import "lib";\n.y { a: $lib; }\n',
    "import-plain.scss": '@import "plain";\n.y { a: $plain; }\n',
    "forward-lib.scss": '@forward "lib";\n',
    "forward-plain.scss": '@forward "plain";\n',
    "via-lib.scss": '@use "forward-lib" as *;\n.z { a: $lib; }\n',
    "via-plain.scss": '@use "forward-plain" as *;\n.z { a: $plain; }\n',
  };

  /** The declaration each importer reaches when the directory `lib` holds `files.lib` and `plain` holds `files.plain`. */
  async function expectDirectories(
    checked: CheckedBuild,
    root: string,
    files: { lib?: string; plain?: string },
  ): Promise<void> {
    const lib = files.lib ? `${files.lib}:1` : undefined;
    const plain = files.plain ? `${files.plain}:1` : undefined;
    for (const file of ["use-lib.scss", "import-lib.scss", "via-lib.scss"]) {
      expect(await definitionLocation(checked, root, { file, line: 2, token: "$lib" }), file).toBe(lib);
    }
    for (const file of ["use-plain.scss", "import-plain.scss", "via-plain.scss"]) {
      expect(await definitionLocation(checked, root, { file, line: 2, token: "$plain" }), file).toBe(plain);
    }
    const graph = edges(checked.index, root);
    for (const file of ["use-lib.scss", "import-lib.scss", "forward-lib.scss"]) {
      expect(graph, file).toContain(`${file} -> ${files.lib ?? "external:lib"}`);
    }
    for (const file of ["use-plain.scss", "import-plain.scss", "forward-plain.scss"]) {
      expect(graph, file).toContain(`${file} -> ${files.plain ?? "external:plain"}`);
    }
  }

  it.each(WARM_BUILDS)(
    "rebinds `lib/_index.scss` and `plain/index.scss` after a delete and a restore ($name)",
    async (warm) => {
      const root = await roots.create("cg-scss-directory-index-");
      await writeFiles(root, { "lib/_index.scss": LIB, "plain/index.scss": PLAIN, ...IMPORTERS });
      let checked = await warmMatchingCold(warm, root);
      await expectDirectories(checked, root, { lib: "lib/_index.scss", plain: "plain/index.scss" });

      await fsp.rm(path.join(root, "lib/_index.scss"));
      checked = await warmMatchingCold(warm, root);
      await expectDirectories(checked, root, { plain: "plain/index.scss" });
      await writeFiles(root, { "lib/_index.scss": LIB });
      checked = await warmMatchingCold(warm, root);
      await expectDirectories(checked, root, { lib: "lib/_index.scss", plain: "plain/index.scss" });

      await fsp.rm(path.join(root, "plain/index.scss"));
      checked = await warmMatchingCold(warm, root);
      await expectDirectories(checked, root, { lib: "lib/_index.scss" });
      await writeFiles(root, { "plain/index.scss": PLAIN });
      checked = await warmMatchingCold(warm, root);
      await expectDirectories(checked, root, { lib: "lib/_index.scss", plain: "plain/index.scss" });

      // The plain index wins over a partial index in the same directory.
      await moveFile(root, "lib/_index.scss", "lib/index.scss");
      checked = await warmMatchingCold(warm, root);
      await expectDirectories(checked, root, { lib: "lib/index.scss", plain: "plain/index.scss" });
      await moveFile(root, "lib/index.scss", "lib/_index.scss");
      checked = await warmMatchingCold(warm, root);
      await expectDirectories(checked, root, { lib: "lib/_index.scss", plain: "plain/index.scss" });
    },
  );

  it.each(WARM_BUILDS)("binds an index added after the importers ($name)", async (warm) => {
    const root = await roots.create("cg-scss-directory-index-add-");
    await writeFiles(root, IMPORTERS);
    let checked = await warmMatchingCold(warm, root);
    await expectDirectories(checked, root, {});

    await writeFiles(root, { "lib/_index.scss": LIB });
    checked = await warmMatchingCold(warm, root);
    await expectDirectories(checked, root, { lib: "lib/_index.scss" });
    await writeFiles(root, { "plain/index.scss": PLAIN });
    checked = await warmMatchingCold(warm, root);
    await expectDirectories(checked, root, { lib: "lib/_index.scss", plain: "plain/index.scss" });
  });

  // `lib/index` is a partial named `index`: the same file as `lib`, reached by another URL.
  it.each(WARM_BUILDS)("binds `lib/index` to the partial index it names ($name)", async (warm) => {
    const root = await roots.create("cg-scss-spelled-index-");
    await writeFiles(root, {
      "lib/_index.scss": LIB,
      "spelled.scss": '@use "lib/index" as li;\n.w { a: li.$lib; }\n',
    });
    const site = { file: "spelled.scss", line: 2, token: "$lib" };
    let checked = await warmMatchingCold(warm, root);
    expect(await definitionLocation(checked, root, site)).toBe("lib/_index.scss:1");

    await fsp.rm(path.join(root, "lib/_index.scss"));
    checked = await warmMatchingCold(warm, root);
    expect(await definitionLocation(checked, root, site)).toBeUndefined();
    await writeFiles(root, { "lib/_index.scss": LIB });
    checked = await warmMatchingCold(warm, root);
    expect(await definitionLocation(checked, root, site)).toBe("lib/_index.scss:1");
  });
});

describe("warm builds follow stylesheet imports of other languages like a cold build", () => {
  it.each(WARM_BUILDS)(
    "keeps `c.less` for a Less import and takes no Sass partial or indented Sass file for it ($name)",
    async (warm) => {
      const root = await roots.create("cg-less-sass-partial-");
      await writeFiles(root, {
        "c.less": "@cvar: 1;\n.c1 { color: red; }\n",
        "main.less": '@import "c";\n.x { .c1(); width: @cvar; }\n',
      });
      let checked = await warmMatchingCold(warm, root);
      expect(edges(checked.index, root)).toContain("main.less -> c.less");

      await fsp.rm(path.join(root, "c.less"));
      checked = await warmMatchingCold(warm, root);
      expect(edges(checked.index, root)).toContain("main.less -> external:c");
      const unchanged = (await warmMatchingCold(warm, root)).extracted;

      // Less takes no partial, and `.sass` is not an indexed language: neither is a file for `c`.
      await writeFiles(root, { "_c.scss": "$a: 1;\n" });
      checked = await warmMatchingCold(warm, root);
      expect(edges(checked.index, root)).toContain("main.less -> external:c");
      expect(checked.extracted).toBe(unchanged + 1);
      await writeFiles(root, { "_c.sass": "$a: 1\n", "c.sass": "$b: 1\n" });
      checked = await warmMatchingCold(warm, root);
      expect(edges(checked.index, root)).toContain("main.less -> external:c");
      expect(checked.extracted).toBe(unchanged);

      await writeFiles(root, { "c.less": "@cvar: 1;\n.c1 { color: red; }\n" });
      checked = await warmMatchingCold(warm, root);
      expect(edges(checked.index, root)).toContain("main.less -> c.less");
    },
  );
});
