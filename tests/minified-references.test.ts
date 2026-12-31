import { describe, expect, it, vi } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildProjectIndex, findReferences } from "../src/index.js";
import { findRenameReferences, findUsageReferences } from "../src/indexer/navigation.js";
import * as navigationReferences from "../src/indexer/navigation-references.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { writeFixtureFiles } from "./languages/callable-consumer-fixtures.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

type Route = "definition" | "usages" | "rename";

const RUST_PACKAGE = '[package]\nname = "scan_slots"\nversion = "0.1.0"\n';

/** Requested names scanned per importing file by one query of the first matching declaration. */
async function scannedNamesByFile(
  files: Record<string, string>,
  declaringFile: string,
  name: string,
  route: Route,
  localExportAliases: readonly string[] = [],
): Promise<Map<string, string[]>> {
  useTypeScriptEngine("reference collector");
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-minified-key-"));
  try {
    const written = await writeFixtureFiles(root, { "Cargo.toml": RUST_PACKAGE, ...files });
    const index = await buildProjectIndex(root, { cache: "off", threads: 1, useNativeWorkers: false });
    const module = index.byFile.get(fileIdentityKey(written[declaringFile]!));
    const definition = module?.locals.find((local) => local.localName === name);
    if (!module || !definition) throw new Error(`Expected declaration ${name}`);
    // Exercise the collector's generic local-export entries; Rust `pub use` entries are re-exports instead.
    for (const exportedAs of localExportAliases) {
      module.exports.push({ type: "local", exportedAs, target: definition });
    }
    const scans = vi.spyOn(navigationReferences, "collectVerifiedNamedNodeReferences");
    try {
      if (route === "definition") await findReferences(index, { def: definition });
      else if (route === "usages") await findUsageReferences(index, { def: definition });
      else await findRenameReferences(index, definition);
      const byFile = new Map<string, string[]>();
      for (const [, candidate, symbolName] of scans.mock.calls) {
        const relative = path.relative(root, candidate).replaceAll("\\", "/");
        const names = byFile.get(relative);
        if (names) names.push(symbolName);
        else byFile.set(relative, [symbolName]);
      }
      return byFile;
    } finally {
      scans.mockRestore();
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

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

describe("unresolved import scan reuse keeps its key complete", () => {
  it.each(["definition", "rename"] as const)(
    "scans each importing Rust module once per alias class (%s)",
    async (route) => {
      const importer = "use crate::vendor::{a, q as alias, r as alternate};\n";
      const scans = await scannedNamesByFile(
        {
          "src/lib.rs": "mod vendor;\nmod user;\nmod other;\n",
          "src/vendor.rs": "fn vendor(a: i32) -> i32 { a }\n",
          "src/user.rs": importer,
          "src/other.rs": importer,
        },
        "src/vendor.rs",
        "a",
        route,
      );
      const names = route === "rename" ? ["a", "a"] : ["a"];
      expect(scans.get("src/user.rs")).toEqual(names);
      expect(scans.get("src/other.rs")).toEqual(names);
    },
  );

  it.each(["definition", "usages", "rename"] as const)("scans each requested export name once (%s)", async (route) => {
    const scans = await scannedNamesByFile(
      {
        "src/lib.rs": "mod vendor;\nmod user;\n",
        "src/vendor.rs": "pub fn a() {}\n",
        "src/user.rs": "use crate::vendor::{q as first, u as second};\nfn run() { first(); second(); }\n",
      },
      "src/vendor.rs",
      "a",
      route,
      ["x", "y"],
    );
    expect([...(scans.get("src/user.rs") ?? [])].sort()).toEqual(["a", "x", "y"]);
  });

  it("keeps an earlier alias from hiding a later renameable binding", async () => {
    const files = {
      "src/lib.rs": "mod vendor;\nmod user;\n",
      "src/vendor.rs": "fn vendor(a: i32) -> i32 { a }\n",
      "src/user.rs": "use crate::vendor::{a as renamed, a};\n",
    };
    const references = await scannedNamesByFile(files, "src/vendor.rs", "a", "definition");
    expect(references.get("src/user.rs")).toEqual(["a"]);
    const rename = await scannedNamesByFile(files, "src/vendor.rs", "a", "rename");
    expect(rename.get("src/user.rs")).toEqual(["a", "a"]);
  });
});
