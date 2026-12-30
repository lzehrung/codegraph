import path from "node:path";
import { rm } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { buildProjectIndexIncremental } from "../src/index.js";
import { createAgentSession } from "../src/agent.js";
import { takeDetailedGraphDebugRecords } from "../src/graphs/detailed-graph-debug.js";
import { DETAILED_GRAPH_SHADOW_COMPARE_FLAG } from "../src/graphs/detailed-graph-shadow.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { withBatch3Fixture } from "./helpers/csharp-java-batch3-fixture.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { coldSnapshot, probeAnswers, requestAt, snapshotOf, writeFiles, type Site } from "./helpers/warm-builds.js";
import { expectWrittenCalls } from "./helpers/written-receiver.js";
import { PYTHON_ATTRIBUTE_SOURCES } from "./helpers/python-attribute-fixture.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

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
  {
    extension: "cs",
    prelude: "using lib;\nnamespace app;\n",
    types: "namespace lib;\npublic class Repo { public void save() {} }\n",
    base: "class Base",
    main: "class Main : Base",
    field: "protected TYPE repo;",
    run: "void run() { repo.save(); }",
    nested: "public class Repo { public void save() {} }",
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
    useTypeScriptEngine("a Python member of a known value");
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
      for (const [step, files, expected, complete] of [
        ["annotation", { "host.py": annotated }, "repo.py", true],
        ["remove annotation", { "host.py": host(construction) }, "repo.py", false],
        [
          "add subclass write",
          {
            "child.py": `${imports}from host import Host\nclass Child(Host):\n    def replace(self): self.repo = Other()\n`,
          },
          "repo.py",
          false,
        ],
        ["remove subclass write", {}, "repo.py", false],
        ["restore annotation", { "host.py": annotated }, "repo.py", true],
        ["change annotation", { "host.py": host("    repo: Other") }, "decoy.py", true],
        [
          "competing write",
          { "host.py": host("    def init(self): self.repo = Repo()\n    def replace(self): self.repo = Other()") },
          null,
          false,
        ],
        [
          "move class",
          { "host.py": "from moved import Host\n", "moved.py": host("    repo: Other") },
          "decoy.py",
          true,
        ],
        ["no declaration", { "moved.py": host("    pass") }, null, false],
        ["base gains attribute", { "parent.py": parent("    repo: Repo") }, "repo.py", true],
        ["restore", { "parent.py": parent("    pass"), "host.py": annotated }, "repo.py", true],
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
          expect(cold.references[i], step).toEqual({ coverage: complete ? "complete" : "partial", sites });
          expect(cold.renames[i], step).toMatchObject({ safe: complete, sites });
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
    vi.stubEnv(DETAILED_GRAPH_SHADOW_COMPARE_FLAG, "1");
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
        const first = !previous;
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
        takeDetailedGraphDebugRecords();
        session.invalidate();
        const warm = await session.loadProject();
        if (!first) {
          expect(takeDetailedGraphDebugRecords().filter((record) => record.kind === "shadow-compare")).toEqual([
            expect.objectContaining({ mode: "incremental", match: true, unitMismatches: 0, keySetMismatches: 0 }),
          ]);
        }
        expect(await probeAnswers(root, warm, probe)).toEqual(cold);
        if (cache === "disk") {
          closeDiskCacheDatabase(root, disk);
          clearMemoryCache();
          const reopened = await buildProjectIndexIncremental(root, disk);
          expect(await probeAnswers(root, await snapshotOf(root, reopened), probe)).toEqual(cold);
        }
      }
    } finally {
      takeDetailedGraphDebugRecords();
      vi.unstubAllEnvs();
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

it("keeps Kotlin data class property edits unsafe when copy labels are not proven", async () => {
  useTypeScriptEngine("a member of a known Java or Kotlin value");
  await withBatch3Fixture(
    "cg-copy-",
    {
      "Line.kt": "package app\ndata class Line(val sku: String)\n",
      "Main.kt": `package app
fun use(l: Line): String {
  val b = l.copy(sku = "x")
  val c = Line(sku = "y")
  return l.sku + b.sku + c.sku
}
class Other(val sku: String)
`,
    },
    async ({ root }) => {
      const property = { file: "Line.kt", line: 2, token: "sku" };
      const result = await probeAnswers(root, await coldSnapshot(root), {
        uses: [{ file: "Main.kt", line: 5, token: "sku" }],
        declarations: [property],
        rename: true,
      });
      expect(result.gotos).toEqual([`Line.kt:2:${(await requestAt(root, property)).column}`]);
      expect(result.references[0]).toMatchObject({ coverage: "partial" });
      expect(result.renames[0]).toMatchObject({ safe: false });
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

it("follows only direct Kotlin property constructions, including in an object expression", async () => {
  useTypeScriptEngine("a member of a known Java or Kotlin value");
  await expectWrittenCalls(
    {
      "lib/Repo.kt": "package lib\nclass Repo { fun save() = 1 }\n",
      "Main.kt": `package app
import lib.Repo
class Main {
    private val first = Repo()
    internal var second = Repo()
    val computed get() = Repo()
    val delegated by lazy { Repo() }
    fun read() = first.save()
    fun explicit() = this.second.save()
    fun getter() = computed.save()
    fun lazyRead() = delegated.save()
    val listener = object : Listener {
        private val innerRepo = Repo()
        override fun changed() = innerRepo.save()
    }
}
interface Listener { fun changed(): Int }
class Decoy { class Repo { fun save() = 2 } }
`,
    },
    "Main.kt",
    { file: "lib/Repo.kt", line: 2, token: "save" },
    { file: "Main.kt", line: 18, token: "save" },
    { 8: "read", 9: "explicit", 10: null, 11: null, 14: "changed" },
  );
});

it("keeps lexical Kotlin property roots inside callbacks unless a receiver can supply the name", async () => {
  useTypeScriptEngine("a receiver in Kotlin");
  await expectWrittenCalls(
    {
      "Main.kt": `package app
import kotlin.concurrent.withLock
import java.util.concurrent.locks.Lock
class Repo { fun save() = "ok" }
class Other { fun save() = "wrong" }
class Empty
class Main(val repo: Repo) {
    fun callback(lock: Lock) = lock.withLock { repo.save() }
    fun template(lock: Lock) = java.util.concurrent.CompletableFuture.runAsync { lock.withLock { "result: \${repo.save()}" } }
    fun applyEmpty(empty: Empty) = empty.apply { repo.save() }
    fun builder() = buildString { append(repo.save()) }
    fun unknown(external: Lock) = external.apply { repo.save() }
}
`,
    },
    "Main.kt",
    { file: "Main.kt", line: 4, token: "save" },
    { file: "Main.kt", line: 5, token: "save" },
    { 8: "callback", 9: "template", 10: "applyEmpty", 11: "builder", 12: null },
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

it("keeps outer Kotlin properties partial behind unindexed lambda receivers", async () => {
  useTypeScriptEngine("a receiver in Kotlin");
  await withBatch3Fixture(
    "cg-unknown-lambda-",
    {
      "Main.kt": `package app
import external.FileSystem
import java.util.zip.ZipOutputStream
class Repo { fun save() {} }
class Decoy { fun save() {} }
fun zip(block: ZipOutputStream.() -> Unit) {}
class Main(private val repo: Repo) {
    fun run(fs: FileSystem) = with(fs) {
        zip { repo.save() }
    }
    fun outer() = repo.save()
}
`,
    },
    async ({ root }) => {
      const site = (line: number, token: string) => ({ file: "Main.kt", line, token });
      const result = await probeAnswers(root, await coldSnapshot(root), {
        uses: [site(9, "repo"), site(9, "save"), site(11, "repo"), site(11, "save")],
        declarations: [site(7, "repo"), site(4, "save"), site(5, "save")],
        rename: true,
      });
      expect(result.gotos).toEqual(["not_found", "not_found", "Main.kt:7:24", "Main.kt:4:18"]);
      expect(result.calls.filter((edge) => edge.includes(":save @"))).toEqual([
        "Main.kt:outer -> Main.kt:save @Main.kt:11:24",
      ]);
      expect(result.references[0]).toEqual({ coverage: "partial", sites: ["Main.kt:11:19", "Main.kt:7:24"] });
      expect(result.renames[0]).toMatchObject({ safe: false, sites: ["Main.kt:11:19", "Main.kt:7:24"] });
    },
  );
});

it("includes a proven Kotlin companion argument and withholds shadowed or unbound property renames", async () => {
  useTypeScriptEngine("a member of a known Java or Kotlin value");
  await withBatch3Fixture(
    "cg-kotlin-property-gaps-",
    {
      "Main.kt": `package app
import app.Main.Companion.queue
class Repo { fun save() {} }
open class Parent { open fun pending() {} }
class Main {
    private val pending = Repo()
    inner class Child : Parent() {
        override fun pending() { pending.save() }
    }
    fun use() { println(limit); queue.save() }
    companion object {
        private const val limit = 7
        val queue = Repo()
    }
}
class Other {
    companion object {
        private val limit = 1
        val queue = Repo()
    }
}
`,
    },
    async ({ root }) => {
      const site = (line: number, token: string, occurrence = 1) => ({ file: "Main.kt", line, token, occurrence });
      const result = await probeAnswers(root, await coldSnapshot(root), {
        uses: [site(8, "pending", 2), site(10, "limit"), site(10, "queue")],
        declarations: [site(6, "pending"), site(12, "limit"), site(13, "queue"), site(18, "limit"), site(19, "queue")],
        rename: true,
        detail: true,
      });
      expect(result.gotos).toEqual(["not_found", "Main.kt:12:27", "Main.kt:13:13"]);
      expect(result.references.map((ref) => (typeof ref === "string" ? ref : ref.coverage))).toEqual([
        "partial",
        "complete",
        "partial",
        "complete",
        "partial",
      ]);
      expect(result.renames.map((rename) => (typeof rename === "string" ? rename : rename.safe))).toEqual([
        false,
        true,
        false,
        true,
        false,
      ]);
      expect(result.references[1]).toMatchObject({ sites: ["Main.kt:10:25", "Main.kt:12:27"] });
      expect(result.renames[1]).toMatchObject({ sites: ["Main.kt:10:25", "Main.kt:12:27"] });
      // The explicit import is for Main's companion, but it does not resolve at the import token.
      expect(result.references[4]).toEqual({
        coverage: "partial",
        sites: ["Main.kt:19:13"],
        unaccountedOccurrence: "Main.kt:2:27",
      });
      expect(result.renames[4]).toEqual({
        safe: false,
        sites: ["Main.kt:19:13"],
        warnings: ["unaccounted_occurrence:Main.kt:2:27"],
      });
    },
  );
});

it("does not claim a complete Kotlin property rename through an unbound companion import in another package", async () => {
  useTypeScriptEngine("a member of a known Java or Kotlin value");
  await withBatch3Fixture(
    "cg-companion-import-",
    {
      "One.kt": "package lib\nclass One { companion object { val value = 1 } }\n",
      "Two.kt": "package lib\nclass Two { companion object { val value = 2 } }\n",
      "app/Main.kt": "package app\nimport lib.One.Companion.value as number\nfun run() = number\n",
    },
    async ({ root }) => {
      const result = await probeAnswers(root, await coldSnapshot(root), {
        uses: [],
        declarations: ["One.kt", "Two.kt"].map((file) => ({ file, line: 2, token: "value" })),
        rename: true,
        detail: true,
      });
      expect(result.references[0]).toMatchObject({ coverage: "partial" });
      expect(result.renames[0]).toMatchObject({ safe: false });
      expect(result.references[1]).toEqual({
        coverage: "partial",
        sites: ["Two.kt:2:36"],
        unaccountedOccurrence: "app/Main.kt:2:26",
      });
      expect(result.renames[1]).toEqual({
        safe: false,
        sites: ["Two.kt:2:36"],
        warnings: ["unaccounted_occurrence:app/Main.kt:2:26"],
      });
    },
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

it("keeps Kotlin extension roots when all project receiver declarations omit the name", async () => {
  useTypeScriptEngine("a receiver in Kotlin");
  await expectWrittenCalls(
    {
      "common/Scope.kt": "package app\nexpect open class Scope\n",
      "platform/Scope.kt": "package app\nactual open class Scope\n",
      "common/Shadow.kt": "package app\nexpect class Shadow\n",
      "platform/Shadow.kt": "package app\nactual class Shadow(val repo: Other)\n",
      "Main.kt": `package app
class Repo { fun save() {} }
class Other { fun save() {} }
class Main(private val repo: Repo) {
    fun Scope.run() { repo.save() }
    fun Scope.nested() { listOf(1).single { repo.save(); true } }
    fun Shadow.unknown() { repo.save() }
}
`,
    },
    "Main.kt",
    { file: "Main.kt", line: 2, token: "save" },
    { file: "Main.kt", line: 3, token: "save" },
    { 5: "run", 6: "nested", 7: null },
  );
});

it("checks an ambiguous Kotlin extension receiver's common and platform bases before using the outer property", async () => {
  useTypeScriptEngine("a receiver in Kotlin");
  await expectWrittenCalls(
    {
      "common/Base.kt": `package lib
interface Base
interface WithRepo { val repo: Other }
class Other { fun save() {} }
expect interface Scope : Base
expect interface Shadow
`,
      "jvm/Scope.kt": `package lib
import java.nio.channels.ReadableByteChannel
actual interface Scope : Base, ReadableByteChannel
actual interface Shadow : WithRepo, ReadableByteChannel
`,
      "app/Main.kt": `package app
import lib.Scope
import lib.Shadow
class Repo { fun save() {} }
class Main(private val repo: Repo) {
    fun Scope.run() { repo.save() }
    fun Shadow.blocked() { repo.save() }
}
`,
    },
    "app/Main.kt",
    { file: "app/Main.kt", line: 4, token: "save" },
    { file: "common/Base.kt", line: 4, token: "save" },
    { 6: "run", 7: null },
  );
});

it("keeps Java qualified fields, pattern binders and imports distinct from inferred receivers", async () => {
  useTypeScriptEngine("a member of a known Java or Kotlin value");
  await expectWrittenCalls(
    {
      "a/Repo.java": "package a;\npublic class Repo { public void save() {} }\n",
      "b/Repo.java": "package b;\npublic class Repo { public void save() {} }\n",
      "app/Main.java": `package app;
import a.Repo;
import java.util.List;
class Main {
  b.Repo r; Repo[] arr; List<Repo> list; static Repo st;
  void q() { r.save(); }
  void ai() { arr[0].save(); }
  void sh(Repo r) { r.save(); }
  void lam() { list.forEach(r -> r.save()); }
  void vr() { var v = new b.Repo(); v.save(); }
  void st() { Main.st.save(); }
  void inst(Object o) {
    if (o instanceof b.Repo r) { r.save(); }
    r.save();
  }
  void sw() { for (b.Repo x : new b.Repo[0]) { x.save(); } }
  void anon() { new Object() { Repo r; void z() { r.save(); } }; }
}
`,
    },
    "app/Main.java",
    { file: "b/Repo.java", line: 2, token: "save" },
    { file: "a/Repo.java", line: 2, token: "save" },
    { 6: "q", 7: null, 9: null, 10: "vr", 13: "inst", 14: "inst", 16: "sw" },
    { 8: "sh", 11: "st", 17: "z" },
  );
});

it("keeps Kotlin qualified and aliased properties distinct from delegated and inferred receivers", async () => {
  useTypeScriptEngine("a member of a known Java or Kotlin value");
  await expectWrittenCalls(
    {
      "a/Repo.kt": "package a\nclass Repo { fun save() {} }\n",
      "b/Repo.kt": "package b\nclass Repo { fun save() {} }\n",
      "app/Main.kt": `package app
import a.Repo
import b.Repo as Other
class Main(val r: b.Repo, val o: Other, plain: Other) {
    val lazyRepo by lazy { Other() }
    var maybe: Repo? = null
    fun q() { r.save() }
    fun al() { o.save() }
    fun d() { lazyRepo.save() }
    fun ms() { maybe?.save() }
    fun sh(r: Repo) { r.save() }
    fun lam(xs: List<Other>) { xs.forEach { r -> r.save() } }
    fun it2(z: Repo) { z.let { it.save() } }
    fun cmp() { Companion.r2.save() }
    companion object { val r2: Other = Other() }
    inner class In { fun x() { r.save() } }
}
`,
    },
    "app/Main.kt",
    { file: "b/Repo.kt", line: 2, token: "save" },
    { file: "a/Repo.kt", line: 2, token: "save" },
    // An unnamed companion has no declaration named Companion in the index.
    { 7: "q", 8: "al", 9: null, 12: null, 13: null, 14: null, 16: "x" },
    { 10: "ms", 11: "sh" },
  );
});

it("keeps C# qualified fields, constructions and pattern binders distinct from an imported namesake", async () => {
  await expectWrittenCalls(
    {
      "a/Repo.cs": "namespace a { public class Repo { public void Save() {} } }\n",
      "b/Repo.cs": "namespace b { public class Repo { public void Save() {} } }\n",
      "app/Main.cs": `using a;
using System.Collections.Generic;
using Other = b.Repo;
namespace app {
  class Main {
    b.Repo r; Repo[] arr; List<Repo> list; Other o; dynamic dyn;
    void Q() { r.Save(); }
    void Al() { o.Save(); }
    void Ai() { arr[0].Save(); }
    void Dy() { dyn.Save(); }
    void Sh(Repo r) { r.Save(); }
    void Lam() { list.ForEach(r => r.Save()); }
    void Vr() { var v = new b.Repo(); v.Save(); }
    void Pat(object z) { if (z is b.Repo k) { k.Save(); } }
    void Out(out Repo w) { w = new Repo(); w.Save(); }
    void Fe() { foreach (var e in list) { e.Save(); } }
    void Fe2() { foreach (Other e in new Other[0]) { e.Save(); } }
  }
}
`,
    },
    "app/Main.cs",
    { file: "b/Repo.cs", line: 1, token: "Save" },
    { file: "a/Repo.cs", line: 1, token: "Save" },
    { 7: "Q", 8: "Al", 9: null, 10: null, 12: null, 13: "Vr", 14: "Pat", 16: null, 17: "Fe2" },
    { 11: "Sh", 15: "Out" },
  );
});

it("keeps a qualified C# field on the aliased type when its namespace spans directories", async () => {
  await expectWrittenCalls(
    {
      "a/Repo.cs": "namespace a; public class Repo { public void Save() {} }\n",
      "b/Repo.cs": "namespace b; public class Repo { public void Save() {} }\n",
      "other/Entry.cs": "namespace b; public class Entry {}\n",
      "app/Main.cs": `using a;
using Other = b.@Repo;
class Main {
  b.Repo repo;
  void Field() { repo.Save(); }
  void Alias(Other other) { other.Save(); }
  void Local(Repo repo) { repo.Save(); }
}
`,
    },
    "app/Main.cs",
    { file: "b/Repo.cs", line: 1, token: "Save" },
    { file: "a/Repo.cs", line: 1, token: "Save" },
    { 5: "Field", 6: "Alias" },
    { 7: "Local" },
    { decoy: false },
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
