import { afterEach, describe, expect, it } from "vitest";
import type { AgentProjectSnapshot } from "../src/agent/session.js";
import { buildProjectIndexIncremental } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import type { BuildOptions } from "../src/indexer/types.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import {
  WARM_BUILDS,
  coldSnapshot,
  detailedEdges,
  probeAnswers,
  snapshotOf,
  warmMatchingCold,
  writeFiles,
  type ProbedAnswers,
  type Site,
} from "./helpers/warm-builds.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  clearMemoryCache();
  await roots.cleanup();
});

/** A block comment in the parameter list of the base declaration, of the override, and in the call of the override. */
type Comments = { base: boolean; derived: boolean; call: boolean };

const NONE: Comments = { base: false, derived: false, call: false };
const COMBINATIONS: Array<[string, Comments]> = [
  ["no comment", NONE],
  ["the base only", { ...NONE, base: true }],
  ["the override only", { ...NONE, derived: true }],
  ["the call only", { ...NONE, call: true }],
  ["the base, the override and the call", { base: true, derived: true, call: true }],
];

type Language = {
  files: (comments: Comments, abstract: boolean) => Record<string, string>;
  use: Site;
  override: Site;
  base: Site;
  /** Whether a concrete base method already counts as a contract member, so its override has an edge too. */
  virtualContract?: boolean;
  /** What the call goes to, the call edge, the override edge of a contract base, and the call site. */
  expected: { goto: string; call: string; overrides: string; useSite: string };
};

const note = (present: boolean): string => (present ? "/* force */ " : "");

const LANGUAGES: Record<string, Language> = {
  java: {
    files: (c, abstract) => ({
      "Base.java": abstract
        ? `package app;\n\npublic abstract class Base {\n  public abstract int save(int a, ${note(c.base)}int b);\n}\n`
        : `package app;\n\npublic class Base {\n  public int save(int a, ${note(c.base)}int b) { return 1; }\n}\n`,
      "Derived.java": `package app;\n\npublic class Derived extends Base {\n  @Override\n  public int save(int a, ${note(c.derived)}int b) { return 2; }\n}\n`,
      "Use.java": `package app;\n\npublic class Use {\n  int run(Derived d) {\n    return d.save(1, ${note(c.call)}2);\n  }\n}\n`,
    }),
    use: { file: "Use.java", line: 5, token: "save" },
    override: { file: "Derived.java", line: 5, token: "save" },
    base: { file: "Base.java", line: 4, token: "save" },
    expected: {
      goto: "Derived.java:5:14",
      call: "Use.java:run -> Derived.java:save @Use.java:5:14",
      overrides: "Derived.java:save -> Base.java:save @Derived.java:3:30",
      useSite: "Use.java:5:14",
    },
  },
  kotlin: {
    files: (c, abstract) => ({
      "Base.kt": abstract
        ? `package app\n\nabstract class Base {\n  abstract fun save(a: Int, ${note(c.base)}b: Int): Int\n}\n`
        : `package app\n\nopen class Base {\n  open fun save(a: Int, ${note(c.base)}b: Int): Int = 1\n}\n`,
      "Derived.kt": `package app\n\nclass Derived : Base() {\n  override fun save(a: Int, ${note(c.derived)}b: Int): Int = 2\n}\n`,
      "Use.kt": `package app\n\nfun run(d: Derived): Int = d.save(1, ${note(c.call)}2)\n`,
    }),
    use: { file: "Use.kt", line: 3, token: "save" },
    override: { file: "Derived.kt", line: 4, token: "save" },
    base: { file: "Base.kt", line: 4, token: "save" },
    expected: {
      goto: "Derived.kt:4:16",
      call: "Use.kt:run -> Derived.kt:save @Use.kt:3:30",
      overrides: "Derived.kt:save -> Base.kt:save @Derived.kt:3:17",
      useSite: "Use.kt:3:30",
    },
  },
  csharp: {
    virtualContract: true,
    files: (c, abstract) => ({
      "Base.cs": abstract
        ? `namespace App;\n\npublic abstract class Base {\n  public abstract int Save(int a, ${note(c.base)}int b);\n}\n`
        : `namespace App;\n\npublic class Base {\n  public virtual int Save(int a, ${note(c.base)}int b) { return 1; }\n}\n`,
      "Derived.cs": `namespace App;\n\npublic class Derived : Base {\n  public override int Save(int a, ${note(c.derived)}int b) { return 2; }\n}\n`,
      "Use.cs": `namespace App;\n\npublic class Use {\n  int Run(Derived d) {\n    return d.Save(1, ${note(c.call)}2);\n  }\n}\n`,
    }),
    use: { file: "Use.cs", line: 5, token: "Save" },
    override: { file: "Derived.cs", line: 4, token: "Save" },
    base: { file: "Base.cs", line: 4, token: "Save" },
    expected: {
      goto: "Derived.cs:4:23",
      call: "Use.cs:Run -> Derived.cs:Save @Use.cs:5:14",
      overrides: "Derived.cs:Save -> Base.cs:Save @Derived.cs:3:24",
      useSite: "Use.cs:5:14",
    },
  },
};

type Answers = ProbedAnswers & { overrides: string[] };

async function answersOf(root: string, snapshot: AgentProjectSnapshot, language: Language): Promise<Answers> {
  const probe = { uses: [language.use], declarations: [language.override, language.base], rename: true };
  const answers = await probeAnswers(root, snapshot, probe);
  return { ...answers, overrides: detailedEdges(root, snapshot.symbolGraph, "overrides") };
}

const CASES = Object.entries(LANGUAGES).flatMap(([name, language]) =>
  [false, true].map((abstract) => ({
    name,
    abstract,
    language,
    title: `${name} with ${abstract ? "an abstract" : "a concrete"} base`,
  })),
);

describe.each(CASES)("comments in the override parameter lists and calls in $title", ({ name, abstract, language }) => {
  /** Every comment spelling must answer as the source without comments, which must resolve to the override. */
  async function check(answers: Answers): Promise<void> {
    const root = await roots.create(`cg-comment-override-control-${name}-`);
    await writeFiles(root, language.files(NONE, abstract));
    const { goto, call, overrides, useSite } = language.expected;
    expect(answers.gotos).toEqual([goto]);
    expect(answers.calls).toEqual([call]);
    expect(answers.overrides).toEqual(abstract || language.virtualContract ? [overrides] : []);
    expect(answers.references[0]).toMatchObject({ sites: [goto, useSite].sort() });
    expect(answers).toEqual(await answersOf(root, await coldSnapshot(root), language));
  }

  it.each(COMBINATIONS)("answers as without comments with a comment in %s", async (_label, comments) => {
    useTypeScriptEngine(
      "an override in Java or Kotlin",
      /no comment|the base only|the override only|the call only|the base, the override and the call/,
    );
    const root = await roots.create(`cg-comment-override-${name}-`);
    await writeFiles(root, language.files(comments, abstract));
    const answers = await answersOf(root, await coldSnapshot(root), language);
    await check(answers);
  });

  describe("warm builds", () => {
    const steps: Array<[string, Comments]> = [
      ["no comment", NONE],
      ["a comment in the override", { ...NONE, derived: true }],
      ["comments in the base and the call as well", { base: true, derived: true, call: true }],
      ["the comment removed from the override", { base: true, derived: false, call: true }],
      ["every comment removed", NONE],
    ];

    it.each(WARM_BUILDS)("answers like a cold build as the comments change ($name)", async (warm) => {
      useTypeScriptEngine(
        "an override in Java or Kotlin",
        /memory update|memory-cache full build|disk update|disk-cache full build/,
      );
      const root = await roots.create(`cg-comment-override-warm-${name}-`);
      for (const [step, comments] of steps) {
        await writeFiles(root, language.files(comments, abstract));
        const { index } = await warmMatchingCold(warm, root);
        const answers = await answersOf(root, await snapshotOf(root, index), language);
        expect(answers, step).toEqual(await answersOf(root, await coldSnapshot(root), language));
        await check(answers);
      }
    });

    it("answers like a cold build when a later process reads the disk cache alone", async () => {
      useTypeScriptEngine("an override in Java or Kotlin", /java|kotlin/i);
      const root = await roots.create(`cg-comment-override-reopened-${name}-`);
      const cacheDir = await roots.create(`cg-comment-override-reopened-cache-${name}-`);
      const options: BuildOptions = { cache: "disk", cacheDir, threads: 1, logLevel: "silent" };
      try {
        for (const [step, comments] of steps) {
          await writeFiles(root, language.files(comments, abstract));
          await buildProjectIndexIncremental(root, options);
          closeDiskCacheDatabase(root, options);
          clearMemoryCache();
          const reopened = await buildProjectIndexIncremental(root, options);
          const answers = await answersOf(root, await snapshotOf(root, reopened), language);
          expect(answers, step).toEqual(await answersOf(root, await coldSnapshot(root), language));
          await check(answers);
        }
      } finally {
        closeDiskCacheDatabase(root, options);
      }
    });
  });
});
