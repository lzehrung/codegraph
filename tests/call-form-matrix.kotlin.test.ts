import { describe, expect, it } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import { findReferences, goToDefinition, symbolId } from "../src/index.js";
import { normalizePath } from "../src/util/paths.js";
import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import { registerMatrixSuite, registerScenarioSuite } from "./call-form-matrix/harness.js";
import { kotlinCells } from "./call-form-matrix/languages/kotlin.js";
import { kotlinScenarios } from "./call-form-matrix/scenarios/kotlin.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { KOTLIN_UNREAD_TAIL_LINE } from "./helpers/kotlin-unread-tail-fixture.js";
import { coldSnapshot, requestAt, snapshotOf, WARM_BUILDS, writeFiles } from "./helpers/warm-builds.js";

const suite = isNativeTreeSitterAvailable() ? describe : describe.skip;

suite("call-form matrix: Kotlin", () => {
  registerMatrixSuite(kotlinCells);
  registerScenarioSuite("kotlin", kotlinScenarios);

  it.each(WARM_BUILDS)("suggests, but does not prove, a wildcard factory beside unread code ($name)", async (warm) => {
    const root = await mkTmpDir("cg-kotlin-incomplete-wildcard-");
    await writeFiles(root, {
      "p/Service.kt": "package p\n\nclass Service(val value: Int)\n",
      "p/Gap.kt": `package p\n\nclass Before\n${KOTLIN_UNREAD_TAIL_LINE}\nfun Service(x: String) = Service(0)\n`,
      "app/Use.kt": 'package app\nimport p.*\nfun use() = Service("x")\n',
    });
    const use = await requestAt(root, { file: "app/Use.kt", line: 3, token: "Service" });
    const declaration = await requestAt(root, { file: "p/Service.kt", line: 3, token: "Service" });
    await warm.build(root, { timings: {} });
    const reopened = await snapshotOf(root, await warm.build(root, { timings: {} }));
    for (const snapshot of [await coldSnapshot(root), reopened]) {
      const target = await goToDefinition(snapshot.index, use);
      expect(target).toMatchObject({
        status: "ok",
        definition: { file: normalizePath(declaration.file), range: { start: { line: 3 } } },
        provenance: { confidence: "low" },
      });
      const result = await findReferences(snapshot.index, declaration);
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected the indexed Service declaration");
      expect(result.referenceCoverage.state).toBe("partial");
      expect(result.references.map(({ file, range }) => [file, range.start.line])).toEqual([
        [normalizePath(declaration.file), 3],
      ]);
      const rename = await previewRenameInSnapshot(snapshot, {
        root,
        handle: symbolId(result.definition),
        newName: "Renamed",
      });
      expect(rename.safe).toBe(false);
    }
  });
});
