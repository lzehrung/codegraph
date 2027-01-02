/** Ruby templates, which nobody reads, and Ruby files that are known by their names. */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import { compileTestPatterns, isTestFilePath } from "../src/impact/test-patterns.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  findReferences,
  symbolId,
  type ProjectIndex,
} from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { createTempProjectRoot, createTempRootRegistry } from "./helpers/filesystem.js";
import {
  coldSnapshot,
  moveFile,
  probeAnswers,
  REOPENED,
  snapshotOf,
  WARM_BUILDS,
  writeFiles,
  type ProbeSites,
} from "./helpers/warm-builds.js";

const FILES: Record<string, string> = {
  "app/plan.rb":
    "class Plan\n  def title = 1\n  def ready? = 2\n  def hidden = 3\n  def self.all = 4\n  def set = @size = 5\nend\n",
  "app/use.rb": "Plan.new.title\nPlan.new.hidden\nPlan.new.ready?\n",
  "app/views/show.html.erb": "<h1><%= @plan.title if ready? %></h1>\n<b><%= @size %></b>\n",
  Rakefile: "Plan.all\n",
  "notes/hidden": "hidden\n",
};

describe("Ruby files without a parser or an extension", () => {
  let root = "";
  let index: ProjectIndex;

  beforeAll(async () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    root = await createTempProjectRoot(
      "cg-ruby-templates-",
      Object.entries(FILES).map(([file, contents]) => ({ path: file, contents })),
    );
    index = await buildProjectIndex(root, { cache: "off", logLevel: "silent" });
  });

  async function usesOf(name: string): Promise<string[]> {
    const file = normalizePath(path.join(root, "app/plan.rb"));
    const def = index.byFile.get(fileIdentityKey(file))!.locals.find(({ localName }) => localName === name);
    const line = FILES["app/plan.rb"]!.split("\n").findIndex((text) => text.includes(name));
    const column = FILES["app/plan.rb"]!.split("\n")[line]!.indexOf(name) + 1;
    const found = await findReferences(index, def ? { def } : { file, line: line + 1, column });
    if (found.status !== "ok") throw new Error(found.reason);
    const files = found.references.map((each) => normalizePath(path.relative(root, each.file)));
    return [found.referenceCoverage.state, ...new Set(files)];
  }

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it("leaves a list open for a name that a template spells", async () => {
    expect(await usesOf("title")).toEqual(["partial", "app/plan.rb", "app/use.rb"]);
    expect(await usesOf("ready?")).toEqual(["partial", "app/plan.rb", "app/use.rb"]);
    expect(await usesOf("@size")).toEqual(["partial", "app/plan.rb"]);
    expect(await usesOf("hidden")).toEqual(["complete", "app/plan.rb", "app/use.rb"]);
  });

  it("reads a Rakefile like any other Ruby file", async () => {
    expect(await usesOf("all")).toEqual(["complete", "Rakefile", "app/plan.rb"]);
  });

  it("lists them for the TypeScript engine as well", async () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "typescript");
    const other = await buildProjectIndex(root, { cache: "off", logLevel: "silent" });
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const names = [...other.byFile.values()].map(({ file }) => normalizePath(path.relative(root, file)));
    expect(names).toEqual(expect.arrayContaining(["Rakefile", "app/views/show.html.erb"]));
    const file = path.join(root, "app/plan.rb");
    const [title, all] = [
      await findReferences(other, { file, line: 2, column: 7 }),
      await findReferences(other, { file, line: 5, column: 12 }),
    ];
    expect(title).toMatchObject({ status: "ok", referenceCoverage: { state: "partial" } });
    expect(all.status === "ok" && all.references.map((each) => path.basename(each.file))).toContain("Rakefile");
  });
});

describe("an index that is kept while Ruby templates and named files change", () => {
  const roots = createTempRootRegistry();

  afterAll(async () => {
    vi.unstubAllEnvs();
    await roots.cleanup();
  });

  const TEMPLATE = "app/views/show.html.erb";
  const PROBE: ProbeSites = {
    uses: [],
    declarations: [
      { file: "app/plan.rb", line: 2, token: "title" },
      { file: "app/plan.rb", line: 4, token: "hidden" },
      { file: "app/plan.rb", line: 5, token: "all" },
    ],
    rename: true,
  };
  /** Each change, the coverage of `title` and whether its rename is safe, and whether `Rakefile` uses `Plan.all`. */
  const STEPS: [string, (root: string) => Promise<void>, title: string, isRakefileRead: boolean][] = [
    ["as written", async () => {}, "partial false", true],
    [
      "another word in the template",
      (root) => writeFiles(root, { [TEMPLATE]: "<%= @plan.titles %>\n" }),
      "complete true",
      true,
    ],
    ["the word again", (root) => writeFiles(root, { [TEMPLATE]: FILES[TEMPLATE]! }), "partial false", true],
    ["no template", (root) => fsp.rm(path.join(root, TEMPLATE)), "complete true", true],
    [
      "a template of another kind",
      (root) => writeFiles(root, { "app/list.jbuilder": "json.name plan.title\n" }),
      "partial false",
      true,
    ],
    ["a file that is none", (root) => moveFile(root, "app/list.jbuilder", "app/list.txt"), "complete true", true],
    ["a Rakefile with another name", (root) => moveFile(root, "Rakefile", "Rakes"), "complete true", false],
    ["the Rakefile again", (root) => moveFile(root, "Rakes", "Rakefile"), "complete true", true],
  ];

  it.each([...WARM_BUILDS, REOPENED])("says what a new one says after each change: $name", async ({ build }) => {
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const root = await roots.create("cg-ruby-templates-kept-");
    await writeFiles(root, FILES);
    for (const [label, change, title, isRakefileRead] of STEPS) {
      await change(root);
      const kept = await probeAnswers(root, await snapshotOf(root, await build(root, { timings: {} })), PROBE);
      expect(kept, label).toEqual(await probeAnswers(root, await coldSnapshot(root), PROBE));
      const [ofTitle, ofHidden, ofAll] = kept.references.map((list, at) => {
        const rename = kept.renames[at]!;
        if (typeof list === "string" || typeof rename === "string") throw new Error(`${label}: no list`);
        return { says: `${list.coverage} ${rename.safe}`, sites: list.sites };
      });
      expect(ofTitle, label).toEqual({ says: title, sites: ["app/plan.rb:2:7", "app/use.rb:1:10"] });
      expect(ofHidden, label).toEqual({ says: "complete true", sites: ["app/plan.rb:4:7", "app/use.rb:2:10"] });
      expect(ofAll!.sites, label).toEqual([...(isRakefileRead ? ["Rakefile:1:6"] : []), "app/plan.rb:5:12"]);
    }
  });
});

describe("files of another language with the name of a Ruby file", () => {
  it("changes nothing that TypeScript answers", async () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const roots = createTempRootRegistry();
    const files = {
      "api.ts": "export function publish(): void {}\n",
      "decoy.ts": "export function publish(): void {}\n",
      "main.ts": 'import { publish } from "./api";\nexport function run(): void {\n  publish();\n}\n',
    };
    const others = { "ui.builder": "<window><publish/></window>\n", Gemfile: "# publish\n", Rakefile: "# publish\n" };
    const probe: ProbeSites = {
      uses: [{ file: "main.ts", line: 3, token: "publish" }],
      declarations: ["api.ts", "decoy.ts"].map((file) => ({ file, line: 1, token: "publish" })),
      rename: true,
    };
    try {
      for (const added of [{}, others]) {
        const root = await roots.create("cg-ruby-names-");
        await writeFiles(root, { ...files, ...added });
        const snapshot = await coldSnapshot(root);
        expect(snapshot.index.byFile.size).toBe(Object.keys({ ...files, ...added }).length);
        const sites = ["api.ts:1:17", "main.ts:1:10", "main.ts:3:3"];
        expect(await probeAnswers(root, snapshot, probe)).toEqual({
          gotos: ["api.ts:1:17"],
          references: [
            { coverage: "complete", sites },
            { coverage: "complete", sites: ["decoy.ts:1:17"] },
          ],
          renames: [
            { safe: true, sites },
            { safe: true, sites: ["decoy.ts:1:17"] },
          ],
          calls: ["main.ts:run -> api.ts:publish @main.ts:3:3"],
        });
      }
    } finally {
      await roots.cleanup();
      vi.unstubAllEnvs();
    }
  });
});

describe("templates beside what nothing else tells apart", () => {
  const roots = createTempRootRegistry();

  afterAll(async () => {
    vi.unstubAllEnvs();
    await roots.cleanup();
  });

  it("are read again after an edit that keeps their size and time", async () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const probe: ProbeSites = {
      uses: [],
      declarations: [{ file: "plan.rb", line: 2, token: "title" }],
      rename: true,
    };
    for (const cacheVerify of [false, true]) {
      const root = await roots.create("cg-ruby-templates-same-size-");
      const template = path.join(root, "show.erb");
      const time = new Date("2026-01-01T00:00:00Z");
      const says = async (text: string) => {
        await writeFiles(root, { "show.erb": text });
        await fsp.utimes(template, time, time);
        closeDiskCacheDatabase(root);
        clearMemoryCache();
        const options = { cache: "disk", cacheStrict: false, cacheVerify, logLevel: "silent" } as const;
        const index = await buildProjectIndexIncremental(root, options);
        const answers = await probeAnswers(root, await snapshotOf(root, index), probe);
        expect(answers).toEqual(await probeAnswers(root, await coldSnapshot(root), probe));
        return answers.renames;
      };
      await writeFiles(root, { "plan.rb": "class Plan\n  def title = 1\n  def owner = 2\nend\n" });
      expect(await says("<%= Plan.new.owner %>\n")).toMatchObject([{ safe: true }]);
      expect(await says("<%= Plan.new.title %>\n")).toMatchObject([{ safe: false }]);
    }
  });

  it("are no tests, although they stand among them", async () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const root = await roots.create("cg-ruby-templates-tests-");
    await writeFiles(root, {
      "src/api.ts": "export function publish() {}\n",
      "tests/api.test.ts": "test('publish', () => {});\n",
      "tests/fixtures/window.builder": "<interface/>\n",
      "tests/fixtures/page.html.erb": "<%= 1 %>\n",
    });
    const snapshot = await coldSnapshot(root);
    const [publish] = snapshot.index.byFile.get(fileIdentityKey(path.join(root, "src/api.ts")))!.locals;
    const preview = await previewRenameInSnapshot(snapshot, { root, handle: symbolId(publish!), newName: "send" });
    expect(preview.candidateTests.map(({ file }) => file)).toEqual(["tests/api.test.ts"]);
    const isTest = (patterns: string[]) => isTestFilePath("tests/page.erb", compileTestPatterns(patterns));
    expect([isTest([]), isTest(["\\.erb$"])]).toEqual([false, true]);
  });
});
