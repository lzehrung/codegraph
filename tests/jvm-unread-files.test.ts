import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { previewRename } from "../src/agent.js";
import {
  buildProjectIndexIncremental,
  findReferences,
  goToDefinition,
  symbolId,
  type ProjectIndex,
} from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { placeOf, withBatch3Fixture, type Place, type Sources } from "./helpers/csharp-java-batch3-fixture.js";
import { isInRust } from "./helpers/engine.js";

type Ask = (index: ProjectIndex, use: Place) => Promise<string>;

/** Checks answers while `file` has its text, while nobody can decode it, and with its text again, from a reopened cache. */
async function whileUnread(
  sources: Sources,
  file: string,
  check: (state: "read" | "unread", index: ProjectIndex, ask: Ask, root: string) => Promise<void>,
): Promise<void> {
  await withBatch3Fixture("cg-jvm-unread-", sources, async ({ root }) => {
    const options = { cache: "disk", threads: 1, logLevel: "silent" } as const;
    const ask: Ask = async (index, use) => {
      const found = await goToDefinition(index, { file: path.join(root, use.file), ...placeOf(sources, use) });
      if (found.status !== "ok") return found.reason ?? found.status;
      const at = path.relative(root, found.definition.file).replaceAll("\\", "/");
      return `${at}:${found.definition.range.start.line} ${found.provenance?.confidence}`;
    };
    try {
      for (const state of ["read", "unread", "read"] as const) {
        const text = sources[file]!;
        await writeFile(path.join(root, file), state === "read" ? text : Buffer.from(`\uFEFF${text}`, "utf16le"));
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
        await check(state, await buildProjectIndexIncremental(root, options), ask, root);
      }
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
}

describe.runIf(isInRust("java"))("a Java or Kotlin file that nobody can decode", () => {
  it("leaves a named import open, unlike one from outside the project", async () => {
    const java = {
      "store/Repo.java": "package store;\npublic class Repo { public void save() {} }\n",
      "other/Repo.java": "package other;\npublic class Repo { public void save() {} }\n",
      "app/Use.java":
        "package app;\nimport store.Repo;\nimport far.Kit;\nclass Use { void go(Repo repo, Kit kit) { repo.save(); } }\n",
    };
    await whileUnread(java, "store/Repo.java", async (state, index, ask) => {
      const type = await ask(index, { file: "app/Use.java", token: "Repo", nth: 2 });
      expect(type).toBe(state === "read" ? "store/Repo.java:2 high" : "The imported module was not found");
      expect(await ask(index, { file: "app/Use.java", token: "Kit", nth: 2 })).toBe("Declared outside the project");
    });
    const kotlin = {
      "ext/Store.kt": "package ext\nclass Repo\nfun Repo.save(text: String) = text\n",
      "other/Store.kt": "package other\nclass Repo\nfun Repo.save(text: String) = text\n",
      "app/Use.kt": 'package app\nimport ext.Repo\nimport ext.save\nfun go(repo: Repo) = repo.save("a")\n',
    };
    await whileUnread(kotlin, "ext/Store.kt", async (state, index, ask) => {
      const call = await ask(index, { file: "app/Use.kt", token: "save", nth: 2 });
      if (state === "read") expect(call).toBe("ext/Store.kt:3 high");
      else expect(call).not.toMatch(/Store\.kt|outside the project/);
    });
  });

  it("makes the `actual` of a farther source set no more than likely", async () => {
    const near = "src/jvmMain/kotlin/p/Path.kt";
    const far = "src/nonAppleMain/kotlin/p/Path.kt";
    const use = "src/jvmTest/kotlin/p/Use.kt";
    const sources = {
      "src/commonMain/kotlin/p/Path.kt": "package p\nexpect class Path { fun name(): Int }\n",
      [near]: "package p\nactual class Path { actual fun name() = 1 }\n",
      [far]: "package p\nactual class Path { actual fun name() = 2 }\n",
      [use]: "package p\nfun run(path: Path) = path.name()\n",
    };
    await whileUnread(sources, near, async (state, index, ask, root) => {
      const call = await ask(index, { file: use, token: "name" });
      expect(call).toBe(state === "read" ? `${near}:2 high` : `${far}:2 low`);
      if (state === "read") return;
      const declared = { file: path.join(root, far), ...placeOf(sources, { file: far, token: "name" }) };
      const list = await findReferences(index, declared);
      if (list.status !== "ok") throw new Error(`no references: ${list.status}`);
      expect(list.referenceCoverage?.state).toBe("partial");
      expect(list.references.map((each) => path.basename(each.file))).not.toContain("Use.kt");
      const handle = symbolId(list.definition);
      const rename = await previewRename({ root, handle, newName: "label" });
      expect(rename.safe).toBe(false);
    });
  });
});
