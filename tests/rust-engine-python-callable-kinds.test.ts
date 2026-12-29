import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { analyzeImpactFromDiff } from "../src/impact/index.js";
import { buildProjectIndex, buildProjectIndexIncremental, type ProjectIndex } from "../src/index.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

const build = { logLevel: "silent", useNativeWorkers: false, threads: 1 } as const;
afterEach(() => {
  vi.unstubAllEnvs();
});

it("reports static and class method arity through both receiver forms", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  const root = await createTempProjectRoot("cg-python-method-arities-", [
    { path: "service.py", contents: "" },
    {
      path: "calls.py",
      contents: `from service import Service
instance = Service()
Service.twice()
Service.twice(1)
instance.twice()
instance.twice(1)
Service.create()
Service.create(1)
instance.create()
instance.create(1)
instance.wrapped(1)
`,
    },
  ]);
  const file = path.join(root, "service.py");
  for (const optional of ["", ", extra=0"]) {
    const twice = `    def twice(n${optional}): pass`;
    const create = `    def create(cls, value${optional}): pass`;
    const wrapped = `    def wrapped(self, value${optional}): pass`;
    await fs.writeFile(
      file,
      `class Service:\n    @staticmethod\n${twice}\n    @classmethod\n${create}\n    @opaque\n${wrapped}\n`,
    );
    const diffText = [
      "diff --git a/service.py b/service.py",
      "--- a/service.py",
      "+++ b/service.py",
      "@@ -3 +3 @@",
      "-    def twice(): pass",
      `+${twice}`,
      "@@ -5 +5 @@",
      "-    def create(cls): pass",
      `+${create}`,
      "@@ -7 +7 @@",
      "-    def wrapped(self): pass",
      `+${wrapped}`,
      "",
    ].join("\n");
    const verify = async (index: ProjectIndex) => {
      const local = index.byFile.get(fileIdentityKey(file))?.locals;
      expect(local?.find(({ localName }) => localName === "wrapped")?.callable?.kind).toBe("instance-method");
      const report = await analyzeImpactFromDiff(root, index, { provider: "raw", diffText });
      for (const [name, kind, mismatches] of [
        ["twice", "static-method", [3, 5]],
        ["create", "class-method", [7, 9]],
      ] as const) {
        expect(local?.find(({ localName }) => localName === name)?.callable).toMatchObject({
          kind,
          arity: { minArgs: 1, maxArgs: optional ? 2 : 1 },
        });
        const warnings = report.changedSymbols
          .find((symbol) => symbol.name === name)
          ?.callCompatibility?.filter((hint) => hint.status === "likely_mismatch");
        expect(warnings?.map((hint) => hint.callsiteRange.start.line).sort((a, b) => a - b)).toEqual(mismatches);
      }
    };
    await verify(await buildProjectIndexIncremental(root, { ...build, cache: "disk" }));
    await verify(await buildProjectIndex(root, { ...build, cache: "off" }));
  }
});
