import path from "node:path";
import { rm } from "node:fs/promises";
import { expect, it } from "vitest";
import { buildProjectIndexIncremental } from "../src/index.js";
import { createAgentSession } from "../src/agent.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { withBatch3Fixture } from "./helpers/csharp-java-batch3-fixture.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { coldSnapshot, probeAnswers, requestAt, snapshotOf, writeFiles, type Site } from "./helpers/warm-builds.js";
import { expectWrittenCalls } from "./helpers/written-receiver.js";
import { PYTHON_ATTRIBUTE_SOURCES } from "./helpers/python-attribute-fixture.js";

const edits = [
  {
    extension: "java",
    prelude: "package app;\nimport lib.Repo;\n",
    types: "package lib;\npublic class Repo { public void save() {} }\n",
    base: "class Base",
    main: "class Main extends Base",
    field: "TYPE repo;",
    run: "void run() { repo.save(); }",
    nested: "static class Repo { void save() {} }",
  },
  {
    extension: "kt",
    prelude: "package app\nimport lib.Repo\n",
    types: "package lib\nclass Repo { fun save() {} }\n",
    base: "open class Base",
    main: "class Main : Base()",
    field: "lateinit var repo: TYPE",
    run: "fun run() { repo.save() }",
    nested: "class Repo { fun save() {} }",
  },
];

it.each(edits)(
  "retargets written .$extension fields after edits, moves, shadowing and import changes in every cache",
  async (row) => {
    const scratch = await mkTmpDir("cg-written-edits-");
    const root = path.join(scratch, "src");
    const disk = { cache: "disk", cacheDir: path.join(scratch, "cache"), threads: 1, logLevel: "silent" } as const;
    const memory = { cache: "memory", threads: 1, logLevel: "silent" } as const;
    const main = `app/Main.${row.extension}`;
    const base = `app/Base.${row.extension}`;
    const repo = `lib/Repo.${row.extension}`;
    const alternate = `lib2/Repo.${row.extension}`;
    const other = `lib/Other.${row.extension}`;
    const use = { file: main, line: 5, token: "save" };
    const location = async (site: Site) => `${site.file}:${site.line}:${(await requestAt(root, site)).column}`;
    try {
      await writeFiles(root, {
        [repo]: row.types,
        [alternate]: row.types.replace("lib", "lib2"),
        [other]: row.types.replace("class Repo", "class Other"),
      });
      for (const options of [memory, disk]) {
        let mainText: string | undefined;
        for (const [type, moved, nested, retarget] of [
          ["Repo", false, false],
          ["lib.Other", false, false],
          ["Repo", true, false],
          ["Repo", true, true],
          ["Repo", true, false],
          ["Repo", true, false, true],
          ["Repo", true, false],
          ["Repo", false, false],
        ] as const) {
          const field = row.field.replace("TYPE", type);
          const nextMain = `${row.prelude}${row.main} {\n${moved ? "" : field}\n${row.run}\n}\n`;
          const prelude = retarget ? row.prelude.replace("lib", "lib2") : row.prelude;
          await writeFiles(root, {
            ...(nextMain === mainText ? {} : { [main]: nextMain }),
            [base]: `${prelude}${row.base} {\n${nested ? row.nested : ""}\n${moved ? field : ""}\n}\n`,
          });
          mainText = nextMain;
          const declarations = [repo, alternate, other].map((file) => ({ file, line: 2, token: "save" }));
          if (nested) declarations.push({ file: base, line: 4, token: "save" });
          const probe = { uses: [use], declarations, rename: true, detail: true };
          let expected = type === "Repo" ? repo : other;
          if (retarget) expected = alternate;
          if (nested) expected = base;
          const snapshot = await coldSnapshot(root);
          for (const mod of snapshot.index.byFile.values()) expect(mod.parseErrorRanges, mod.file).toEqual([]);
          const cold = await probeAnswers(root, snapshot, probe);
          const message = `${options.cache}: ${type} moved=${moved} nested=${nested} imports=${retarget ? "lib2" : "lib"}`;
          const target = declarations.find((site) => site.file === expected)!;
          const site = await location(use);
          expect(cold.gotos, message).toEqual([await location(target)]);
          expect(cold.calls, message).toEqual([`${main}:run -> ${expected}:save @${site}`]);
          for (const [i, declaration] of declarations.entries()) {
            const sites = [await location(declaration)];
            if (declaration === target) sites.push(site);
            expect(cold.references[i], message).toEqual({ coverage: "complete", sites: sites.sort() });
            // An exact member reference can still lack a proven C# import declaration range.
            const safe = row.extension !== "cs" || type !== "lib.Other" || declaration !== target;
            expect(cold.renames[i], message).toMatchObject({ safe, sites });
          }
          const warm = await buildProjectIndexIncremental(root, options);
          expect(await probeAnswers(root, await snapshotOf(root, warm), probe), message).toEqual(cold);
          if (options.cache === "disk") {
            closeDiskCacheDatabase(root, disk);
            clearMemoryCache();
            const reopened = await buildProjectIndexIncremental(root, disk);
            expect(await probeAnswers(root, await snapshotOf(root, reopened), probe), `reopened ${message}`).toEqual(
              cold,
            );
          }
        }
      }
    } finally {
      closeDiskCacheDatabase(root, disk);
      clearMemoryCache();
      await rm(scratch, { recursive: true, force: true });
    }
  },
);

it.each(["memory", "disk"] as const)(
  "keeps Python attribute edits and the incremental graph fresh in %s",
  async (cache) => {
    const scratch = await mkTmpDir("cg-python-attribute-edits-");
    const root = path.join(scratch, "source");
    const options = { cache, cacheDir: path.join(scratch, "cache"), threads: 1, logLevel: "silent" } as const;
    const session = createAgentSession({ root, buildOptions: options, freshness: { policy: "manual" } });
    const targets = ["repo.py", "decoy.py"].map((file) => ({ file, line: 3, token: "save" }));
    const use = { file: "use.py", line: 2, token: "save" };
    const probe = { uses: [use], declarations: targets, rename: true, detail: true };
    const imports = "from repo import Repo\nfrom decoy import Repo as Other\n";
    const host = (body: string): string => `${imports}from parent import Parent\nclass Host(Parent):\n${body}\n`;
    const parent = (body: string): string => `${imports}class Parent:\n${body}\n`;
    const construction = "    def init(self): self.repo = Repo()";
    const annotated = host(`    repo: Repo\n${construction}`);
    try {
      const { "repo.py": repo, "decoy.py": decoy } = PYTHON_ATTRIBUTE_SOURCES;
      await writeFiles(root, {
        "repo.py": repo,
        "decoy.py": decoy,
        "use.py": "from host import Host\ndef run(h: Host): h.repo.save()\n",
        "parent.py": parent("    pass"),
      });
      for (const [step, files, expected] of [
        ["annotation", { "host.py": annotated }, "repo.py"],
        ["remove annotation", { "host.py": host(construction) }, "repo.py"],
        [
          "add subclass write",
          {
            "child.py": `${imports}from host import Host\nclass Child(Host):\n    def replace(self): self.repo = Other()\n`,
          },
          null,
        ],
        ["remove subclass write", {}, "repo.py"],
        ["restore annotation", { "host.py": annotated }, "repo.py"],
        ["change annotation", { "host.py": host("    repo: Other") }, "decoy.py"],
        [
          "competing write",
          { "host.py": host("    def init(self): self.repo = Repo()\n    def replace(self): self.repo = Other()") },
          null,
        ],
        ["move class", { "host.py": "from moved import Host\n", "moved.py": host("    repo: Other") }, "decoy.py"],
        ["no declaration", { "moved.py": host("    pass") }, null],
        ["base gains attribute", { "parent.py": parent("    repo: Repo") }, "repo.py"],
        ["restore", { "parent.py": parent("    pass"), "host.py": annotated }, "repo.py"],
      ] as const) {
        await writeFiles(root, files);
        if (step === "remove subclass write") await rm(path.join(root, "child.py"));
        if (step === "restore") await rm(path.join(root, "moved.py"));
        const full = await coldSnapshot(root);
        const cold = await probeAnswers(root, full, probe);
        const site = "use.py:2:26";
        expect(cold.gotos, step).toEqual([expected ? `${expected}:3:9` : "not_found"]);
        expect(
          cold.calls.filter((edge) => edge.includes(":save @")),
          step,
        ).toEqual(expected ? [`use.py:run -> ${expected}:save @${site}`] : []);
        for (const [i, { file }] of targets.entries()) {
          const sites = [`${file}:3:9`, ...(file === expected ? [site] : [])];
          const coverage = expected ? { coverage: "complete" } : { coverage: "partial", unaccountedOccurrence: site };
          expect(cold.references[i], step).toEqual({ ...coverage, sites });
          expect(cold.renames[i], step).toMatchObject({ safe: !!expected, sites });
        }
        session.invalidate();
        const warm = await session.loadProject();
        expect(warm.symbolGraph, step).toEqual(full.symbolGraph);
        expect(await probeAnswers(root, warm, probe), step).toEqual(cold);
        if (cache === "disk") {
          closeDiskCacheDatabase(root, options);
          clearMemoryCache();
          const reopened = await buildProjectIndexIncremental(root, options);
          const snapshot = await snapshotOf(root, reopened);
          expect(snapshot.symbolGraph, step).toEqual(full.symbolGraph);
          expect(await probeAnswers(root, snapshot, probe), step).toEqual(cold);
        }
      }
    } finally {
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
      await rm(scratch, { recursive: true, force: true });
    }
  },
);

it.each(["memory", "disk"] as const)(
  "keeps Swift's written receiver, extension and nested type answers fresh in the %s cache",
  async (cache) => {
    const scratch = await mkTmpDir("cg-swift-written-edits-");
    const root = path.join(scratch, "src");
    const disk = { cache: "disk", cacheDir: path.join(scratch, "cache"), threads: 1, logLevel: "silent" } as const;
    const use = { file: "Use.swift", line: 1, token: "runRepo" };
    const extension = { file: "Extra.swift", line: 1, token: use.token };
    const other = { file: "Types.swift", line: 2, token: use.token };
    const moved = "Moved.swift";
    const nested = { file: moved, line: 2, token: use.token };
    const mark = (site: Site) => requestAt(root, site).then(({ column }) => `${site.file}:${site.line}:${column}`);
    const session = createAgentSession({
      root,
      buildOptions: { ...disk, cache },
      freshness: { policy: "manual" },
    });
    try {
      await writeFiles(root, {
        "Use.swift": "class Child: Base { func visit() { self.repo.runRepo() } }\n",
        "Types.swift": "struct Repo {}\nstruct Other { func runRepo() {} }\n",
      });
      let previous: string | undefined;
      for (const [file, type, withNested, withExtension, target] of [
        ["Base.swift", "Repo", false, true, extension],
        ["Base.swift", "Other", false, true, other],
        [moved, "Other", false, true, other],
        [moved, "Repo", false, true, extension],
        [moved, "Repo", false, false, null],
        [moved, "Repo", true, false, nested],
        ["Base.swift", "Repo", false, true, extension],
      ] as const) {
        if (previous && previous !== file) await rm(path.join(root, previous));
        await writeFiles(root, {
          [file]: `class Base {\n${withNested ? "  struct Repo { func runRepo() {} }\n" : ""}  let repo: ${type} = .init()\n}\n`,
          [extension.file]: withExtension ? "extension Repo { func runRepo() {} }\n" : "extension Repo {}\n",
        });
        previous = file;
        const declarations = [other, ...(withExtension ? [extension] : []), ...(withNested ? [nested] : [])];
        const probe = { uses: [use], declarations, rename: true, detail: true };
        const snapshot = await coldSnapshot(root);
        const cold = await probeAnswers(root, snapshot, probe);
        const at = await mark(use);
        expect(cold.gotos).toEqual([target ? await mark(target) : "not_found"]);
        expect(cold.calls.filter((edge) => edge.includes(`:${use.token} @`))).toEqual(
          target ? [`Use.swift:visit -> ${target.file}:${use.token} @${at}`] : [],
        );
        for (const [i, declaration] of declarations.entries()) {
          const sites = [await mark(declaration)];
          if (declaration === target) sites.push(at);
          expect(cold.references[i]).toEqual({ coverage: target ? "complete" : "partial", sites: sites.sort() });
        }
        session.invalidate();
        const warm = await session.loadProject();
        expect(await probeAnswers(root, warm, probe)).toEqual(cold);
        if (cache === "disk") {
          closeDiskCacheDatabase(root, disk);
          clearMemoryCache();
          const reopened = await buildProjectIndexIncremental(root, disk);
          expect(await probeAnswers(root, await snapshotOf(root, reopened), probe)).toEqual(cold);
        }
      }
    } finally {
      closeDiskCacheDatabase(root, disk);
      clearMemoryCache();
      await rm(scratch, { recursive: true, force: true });
    }
  },
);

it("includes the indirect Java consumer in a field rename without importing its declaring type", async () => {
  await withBatch3Fixture(
    "cg-indirect-",
    {
      "a/Repo.java": "package a;\npublic class Repo { public int count; }\n",
      "b/Holder.java": "package b;\nimport a.Repo;\npublic class Holder { public Repo repo; }\n",
      "c/Consumer.java":
        "package c;\nimport b.Holder;\nclass Consumer { int read(Holder h) { return h.repo.count; } }\nclass Other { int count; }\n",
    },
    async ({ root }) => {
      const target = { file: "a/Repo.java", line: 2, token: "count" };
      const site = { file: "c/Consumer.java", line: 3, token: "count" };
      const decoy = { ...site, line: 4 };
      const result = await probeAnswers(root, await coldSnapshot(root), {
        uses: [site],
        declarations: [target, decoy],
        rename: true,
      });
      const location = async (where: Site) => `${where.file}:${where.line}:${(await requestAt(root, where)).column}`;
      expect(result.gotos).toEqual([await location(target)]);
      for (const answers of [result.references, result.renames]) {
        expect(answers[0]).toMatchObject({ sites: [await location(target), await location(site)] });
        expect(answers[1]).toMatchObject({ sites: [await location(decoy)] });
      }
    },
  );
});

it("never offers a safe C# property rename that leaves its interface behind", async () => {
  await withBatch3Fixture(
    "cg-implementation-",
    {
      "Store.cs":
        "namespace App;\npublic class Repo { public int Save() => 1; }\npublic interface IHolder { Repo Repo { get; } }\n",
      "Holder.cs": "namespace App;\npublic class Holder : IHolder {\n  public Repo Repo { get; } = new Repo();\n}\n",
      "Main.cs": "namespace App;\nclass Main { int Run(IHolder h, Holder c) => h.Repo.Save() + c.Repo.Save(); }\n",
    },
    async ({ root }) => {
      const property = { file: "Holder.cs", line: 3, token: "Repo", occurrence: 2 };
      const contract = { file: "Store.cs", line: 3, token: "Repo", occurrence: 2 };
      const uses = [1, 2].map((occurrence) => ({ file: "Main.cs", line: 2, token: "Repo", occurrence }));
      const result = await probeAnswers(root, await coldSnapshot(root), {
        uses,
        declarations: [property],
        rename: true,
        newName: "Store",
      });
      const location = async (where: Site) => `${where.file}:${where.line}:${(await requestAt(root, where)).column}`;
      expect(result.gotos).toEqual([await location(contract), await location(property)]);
      const rename = result.renames[0];
      expect(rename).toMatchObject({
        sites: expect.arrayContaining([await location(property), await location(uses[1]!)]),
      });
      if (typeof rename === "object" && rename.safe) expect(rename.sites).toContain(await location(contract));
    },
  );
});

it("keeps a C# primary-constructor parameter distinct from an explicit inherited field", async () => {
  await expectWrittenCalls(
    {
      "Repo.cs":
        "namespace App;\npublic class A { public int Save() => 1; }\npublic class B { public int Save() => 2; }\npublic class Base { protected B repo; }\n",
      "Main.cs": "namespace App;\nclass Main(A repo) : Base {\n  int Run() => this.repo.Save();\n}\n",
    },
    "Main.cs",
    { file: "Repo.cs", line: 3, token: "Save" },
    { file: "Repo.cs", line: 2, token: "Save" },
    { 3: "Run" },
  );
});

it("resolves the closer Kotlin receiver property even across an ordinary trailing lambda", async () => {
  await expectWrittenCalls(
    {
      "Main.kt": `package app
import java.util.concurrent.CompletableFuture
class Repo { fun save() = 1 }
class Other { fun save() = 2 }
class Scope(val repo: Other)
fun scoped(block: Scope.() -> Int) = Scope(Other()).block()
open class Base(val repo: Repo)
class Main(repo: Repo) : Base(repo) {
    fun viaWith(other: Scope) = with(other) { repo.save() }
    fun nested(other: Scope) = with(other) { CompletableFuture.runAsync { repo.save() } }
    fun viaScope() = scoped { repo.save() }
}
`,
    },
    "Main.kt",
    { file: "Main.kt", line: 4, token: "save" },
    { file: "Main.kt", line: 3, token: "save" },
    { 9: "viaWith", 10: "nested", 11: "viaScope" },
  );
});

it("binds a bare Kotlin argument to its proven inherited property, not a sibling's property", async () => {
  await withBatch3Fixture(
    "cg-inherited-argument-",
    {
      "Base.kt": "package app\nopen class Base { protected val total = 5 }\n",
      "Host.kt":
        "package app\nclass Host : Base() { fun read() { println(total) } }\nclass Decoy { private val total = 7 }\n",
    },
    async ({ root }) => {
      const result = await probeAnswers(root, await coldSnapshot(root), {
        uses: [{ file: "Host.kt", line: 2, token: "total" }],
        declarations: [
          { file: "Base.kt", line: 2, token: "total" },
          { file: "Host.kt", line: 3, token: "total" },
        ],
        rename: true,
      });
      expect(result.gotos).toEqual(["Base.kt:2:33"]);
      expect(result.references[0]).toMatchObject({ coverage: "complete", sites: ["Base.kt:2:33", "Host.kt:2:44"] });
      expect(result.renames[0]).toMatchObject({ safe: true, sites: ["Base.kt:2:33", "Host.kt:2:44"] });
      expect(result.references[1]).toMatchObject({ coverage: "complete" });
      expect(result.renames[1]).toMatchObject({ safe: true });
    },
  );
});

it("reads a Kotlin extension getter's property on its receiver, not a different constructor parameter", async () => {
  await withBatch3Fixture(
    "cg-extension-value-",
    {
      "Main.kt": `package app
data class Record(val name: String)
data class Other(val name: String)
val Record.summary: String get() = name
val Other.label: String get() = name
`,
    },
    async ({ root }) => {
      const site = (line: number) => ({ file: "Main.kt", line, token: "name" });
      const result = await probeAnswers(root, await coldSnapshot(root), {
        uses: [site(4), site(5)],
        declarations: [site(2), site(3)],
        rename: true,
      });
      expect(result.gotos).toEqual(["Main.kt:2:23", "Main.kt:3:22"]);
      for (const answers of [result.references, result.renames]) {
        expect(answers[0]).toMatchObject({ sites: ["Main.kt:2:23", "Main.kt:4:36"] });
        expect(answers[1]).toMatchObject({ sites: ["Main.kt:3:22", "Main.kt:5:33"] });
      }
    },
  );
});

it.each(["memory", "disk"] as const)(
  "updates scoped extension calls and static members in the %s cache",
  async (cache) => {
    const scratch = await mkTmpDir("cg-written-alternate-members-");
    const root = path.join(scratch, "src");
    const disk = { cache: "disk", cacheDir: path.join(scratch, "cache"), threads: 1, logLevel: "silent" } as const;
    const session = createAgentSession({
      root,
      buildOptions: { ...disk, cache },
      freshness: { policy: "manual" },
    });
    const java = { file: "jvm/Repo.java", line: 2, token: "touch" };
    const kotlin = { file: "ext/Touch.kt", line: 3, token: "touch" };
    const csharp = { file: "ext/Touch.cs", line: 3, token: "Touch" };
    const kotlinDecoy = { file: "decoy/Touch.kt", line: 3, token: "touch" };
    const csharpDecoy = { file: "decoy/Touch.cs", line: 3, token: "Touch" };
    const uses: Site[] = [
      { file: "jvm/Run.java", line: 2, token: "touch" },
      { file: "app/Run.kt", line: 4, token: "touch" },
      { file: "app/Run.cs", line: 3, token: "Touch" },
    ];
    const kotlinExtension = "package ext\nimport model.Item\nfun Item.touch() = 1\n";
    const csharpExtension =
      "using Model;\nnamespace Ext;\npublic static class Extensions { public static int Touch(this Item item) => 1; }\n";
    const sources = (active: string) => ({
      "app/Run.kt": `package app\nimport model.Item\nimport ${active}.touch\nfun run(item: Item) = item.touch()\n`,
      "app/Run.cs": `using Model;\nusing ${active === "ext" ? "Ext" : "Decoy"};\nclass Run { int Call(Item item) => item.Touch(); }\n`,
    });
    const location = async (site: Site) => `${site.file}:${site.line}:${(await requestAt(root, site)).column}`;
    try {
      await writeFiles(root, {
        "model/Item.kt": "package model\nclass Item\n",
        "model/Item.cs": "namespace Model;\npublic class Item {}\n",
        [kotlinDecoy.file]: kotlinExtension.replace("package ext", "package decoy"),
        [csharpDecoy.file]: csharpExtension.replace("namespace Ext", "namespace Decoy"),
        [kotlin.file]: kotlinExtension,
        [csharp.file]: csharpExtension,
        "jvm/Run.java": "package jvm;\nclass Run { int call(Repo repo) { return repo.touch(); } }\n",
        [java.file]: "package jvm;\nclass Repo { static int touch() { return 1; } }\n",
        ...sources("ext"),
      });
      for (const step of ["initial", "import", "restore-import", "delete", "restore", "modifier"] as const) {
        if (step === "import") await writeFiles(root, sources("decoy"));
        if (step === "restore-import") await writeFiles(root, sources("ext"));
        if (step === "delete") {
          await rm(path.join(root, kotlin.file));
          await rm(path.join(root, csharp.file));
        }
        if (step === "restore")
          await writeFiles(root, { [kotlin.file]: kotlinExtension, [csharp.file]: csharpExtension });
        if (step === "modifier")
          await writeFiles(root, { [java.file]: "package jvm;\nclass Repo { int touch() { return 1; } }\n" });
        const declarations = [java, kotlinDecoy, csharpDecoy];
        if (step !== "delete") declarations.push(kotlin, csharp);
        const targetKotlin = step === "import" ? kotlinDecoy : kotlin;
        const targetCsharp = step === "import" ? csharpDecoy : csharp;
        const targets = step === "delete" ? [java] : [java, targetKotlin, targetCsharp];
        const probe = { uses, declarations, rename: true, detail: true };
        const cold = await probeAnswers(root, await coldSnapshot(root), probe);
        const expected = await Promise.all(targets.map(location));
        if (step === "delete") expected.push("not_found", "not_found");
        expect(cold.gotos, step).toEqual(expected);
        expect(cold.calls, step).toEqual(
          (
            await Promise.all(
              targets.map(async (target, i) => {
                const from = ["call", "run", "Call"][i];
                return `${uses[i]!.file}:${from} -> ${target.file}:${target.token} @${await location(uses[i]!)}`;
              }),
            )
          ).sort(),
        );
        for (const [i, declaration] of declarations.entries()) {
          let useIndex = 2;
          if (declaration.file.endsWith(".java")) useIndex = 0;
          else if (declaration.file.endsWith(".kt")) useIndex = 1;
          const use = uses[useIndex]!;
          const at = await location(use);
          const references = cold.references[i];
          const rename = cold.renames[i];
          expect(typeof references === "object" && references.sites.includes(at), step).toBe(
            targets.includes(declaration),
          );
          expect(typeof rename === "object" && rename.sites.includes(at), step).toBe(targets.includes(declaration));
        }
        session.invalidate();
        expect(await probeAnswers(root, await session.loadProject(), probe), step).toEqual(cold);
        if (cache === "disk") {
          closeDiskCacheDatabase(root, disk);
          clearMemoryCache();
          const reopened = await buildProjectIndexIncremental(root, disk);
          expect(await probeAnswers(root, await snapshotOf(root, reopened), probe), step).toEqual(cold);
        }
      }
    } finally {
      closeDiskCacheDatabase(root, disk);
      clearMemoryCache();
      await rm(scratch, { recursive: true, force: true });
    }
  },
);
