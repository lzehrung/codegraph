import { describe, expect, it, vi } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildProjectIndex, findReferences } from "../src/index.js";
import { findRenameReferences, findUsageReferences } from "../src/indexer/navigation.js";
import * as navigationReferences from "../src/indexer/navigation-references.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { writeFixtureFiles } from "./languages/callable-consumer-fixtures.js";

describe("minified script references through document imports", () => {
  it.each([4, 20])("bounds repeated spelling scans with %i ambiguous script names", async (nameCount) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-minified-reference-work-"));
    const names = "abcdefghijklmnopqrst".slice(0, nameCount).split("");
    const parameters = names.join(",");
    const body = names.join("+");
    const source = (prefix: string): string =>
      `function ${prefix}0(${parameters}){return ${body}}function ${prefix}1(${parameters}){return ${body}}`;
    try {
      const files = await writeFixtureFiles(root, {
        "vendor.js": source("vendor"),
        "decoy.js": source("decoy"),
        "page.html":
          '<script src="./vendor.js"></script><script src="./decoy.js"></script><section id="marker">read</section>',
      });
      const index = await buildProjectIndex(root, { cache: "off", threads: 1, useNativeWorkers: false });
      const page = index.byFile.get(fileIdentityKey(files["page.html"]!));
      expect(page?.nativeOutcome).toBe("used");
      for (const asset of ["vendor.js", "decoy.js"] as const) {
        const file = files[asset]!;
        const module = index.byFile.get(fileIdentityKey(file));
        expect(module?.nativeOutcome).toBe("used");
        const definition = module?.locals.find((local) => local.localName === "a");
        if (!definition) throw new Error("Expected first script parameter");
        const expanded = page?.imports.filter(
          (binding) => binding.kind === "named" && binding.resolved === file && names.includes(binding.local),
        );
        expect(expanded).toHaveLength(nameCount);
        const scans = vi.spyOn(navigationReferences, "collectVerifiedNamedNodeReferences");
        try {
          for (const route of ["definition", "position", "usages", "rename"] as const) {
            scans.mockClear();
            let result;
            if (route === "definition") result = await findReferences(index, { def: definition });
            else if (route === "position") {
              result = await findReferences(index, {
                file,
                line: definition.range.start.line,
                column: definition.range.start.column,
              });
            } else if (route === "usages") result = await findUsageReferences(index, { def: definition });
            else result = await findRenameReferences(index, definition);
            expect(result.status).toBe("ok");
            if (result.status !== "ok") throw new Error("Expected script references");
            // A page sees no parameter of the scripts that it loads.
            expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
            const includesDeclaration = route === "definition" || route === "position";
            const firstUse = source(asset.slice(0, -3)).indexOf("return a") + "return ".length;
            const expectedOffsets = includesDeclaration ? [definition.range.start.index, firstUse] : [firstUse];
            expect(result.references.map((reference) => [reference.file, reference.range.start.index])).toEqual(
              expectedOffsets.map((offset) => [file, offset]),
            );
            expect(result.references.every((reference) => !reference.via)).toBe(true);
            const pageScans = scans.mock.calls.filter(([, candidate]) => candidate === files["page.html"]);
            expect(pageScans.map(([, , name]) => name)).toEqual([]);
          }
        } finally {
          scans.mockRestore();
        }
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
