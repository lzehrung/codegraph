import { describe, expect, it } from "vitest";
import { selectAffectedTests } from "../scripts/test-related-lib.mjs";

function select(changedFiles: string[], sources: Record<string, string>, baseManifests: Record<string, string> = {}) {
  const files = Object.keys(sources);
  return selectAffectedTests({
    changedFiles,
    files,
    testFiles: files.filter((file) => file.endsWith(".test.ts")),
    readFile: (file: string) => sources[file],
    readBaseManifest: (file: string) => baseManifests[file],
  });
}

const otherTest = "tests/unrelated.test.ts";

describe("affected Vitest selection", () => {
  it("selects present changed tests, not deleted tests or unrelated ones", () => {
    const { selected } = select(["tests/new.test.ts", "tests/removed.test.ts"], {
      "tests/new.test.ts": "",
      [otherTest]: "",
    });
    expect([...selected]).toEqual([["tests/new.test.ts", "changed test"]]);
  });

  it("selects direct and nested users of a changed test helper without following comments", () => {
    const helper = "tests/helpers/data.ts";
    const { full, selected } = select([helper], {
      "tests/direct.test.ts": 'import "./helpers/data.js";',
      "tests/nested.test.ts": 'import "./helpers/wrapper.js";',
      [otherTest]: '// import "./helpers/data.js";',
      "tests/unrelated-2.test.ts": "",
      "tests/helpers/wrapper.ts": 'export { value } from "./data.js";',
      [helper]: "",
    });
    expect(full).toBe(false);
    expect([...selected]).toEqual([
      ["tests/direct.test.ts", `test helper: ${helper}`],
      ["tests/nested.test.ts", `test helper: ${helper}`],
    ]);
  });

  it("falls back for a helper reached by more than half the tests, counting each test once", () => {
    const helper = "tests/helpers/data.ts";
    const direct = 'import { value } from "./helpers/data.js"; import "./helpers/wrapper.js";';
    const { full, selected } = select([helper], {
      "tests/a.test.ts": direct,
      "tests/b.test.ts": direct,
      "tests/c.test.ts": 'import "./helpers/wrapper.js";',
      "tests/helpers/wrapper.ts": 'export { value } from "./data.js";',
      [helper]: "",
      [otherTest]: "",
      "tests/unrelated-2.test.ts": "",
    });
    expect(full).toBe(true);
    expect(selected.size).toBe(5);
    expect(selected.get(otherTest)).toContain(`shared test helper: ${helper}`);
  });

  it("selects a direct import of a deleted source file, not imports through unchanged modules", () => {
    const leaf = "src/feature/leaf.ts";
    const { selected } = select([leaf], {
      "tests/direct.test.ts": 'import type { Item } from "@/feature/leaf.js";',
      "tests/one.test.ts": 'const load = () => import("../src/near.js");',
      "tests/two.test.ts": 'import "../src/middle.js";',
      "tests/tool.test.ts": 'import "../scripts/bridge.mjs";',
      "scripts/bridge.mjs": 'import "../src/feature/leaf.js";',
      "src/near.ts": 'export { Item } from "./feature/leaf.js";',
      "src/middle.ts": 'import "./near.js";',
      // The diff can contain a deleted file, which remains an import target.
    });
    expect([...selected]).toEqual([["tests/direct.test.ts", `direct import: ${leaf}`]]);
  });

  it.each(["index", "agent", "indexer", "graphs", "languages", "mcp", "impact/index"])(
    "stops at the %s public barrel unless the barrel itself changed",
    (barrel) => {
      const leaf = "src/private.ts";
      const terminal = `src/${barrel}.ts`;
      const sources = {
        "tests/consumer.test.ts": `import "@/${barrel}.js";`,
        "tests/alias.test.ts": 'import "@lzehrung/codegraph";',
        [terminal]: `export { item } from "@/private.js";`,
        [leaf]: "",
      };
      expect(select([leaf], sources).selected.size).toBe(0);
      expect(select([terminal], sources).selected.get("tests/consumer.test.ts")).toBe(`direct import: ${terminal}`);
      expect(select([terminal], sources).selected.has("tests/alias.test.ts")).toBe(barrel === "index");
    },
  );

  it("includes direct consumers of changed tooling modules", () => {
    const script = "scripts/run.mjs";
    const { selected } = select([script], {
      "tests/runner.test.ts": 'import "../scripts/run.mjs";',
      [otherTest]: 'import "../scripts/run-other.mjs";',
      [script]: "",
    });
    expect([...selected]).toEqual([["tests/runner.test.ts", `direct import: ${script}`]]);
  });

  it.each([
    "src/languages/definitions/go.ts",
    "src/indexer/scope-binding-policies/go-binding.ts",
    "src/util/resolution/go.ts",
    "src/native/file-go-metadata.ts",
  ])("selects the language and call-form suites for %s without substring matches", (file) => {
    const { selected } = select([file, "src/algorithm.ts", "src/pythonish.ts"], {
      "tests/languages/go.test.ts": "",
      "tests/call-form-matrix.go.test.ts": "",
      "tests/languages/python.test.ts": "",
      "tests/languages/typescript.test.ts": "",
    });
    expect([...selected]).toEqual([
      ["tests/languages/go.test.ts", `go language: ${file}`],
      ["tests/call-form-matrix.go.test.ts", `go language: ${file}`],
    ]);
  });

  it("maps different language and runner names and keeps other runners out", () => {
    const { selected } = select(["src/languages/definitions/javascript.ts"], {
      "tests/languages/javascript.test.ts": "",
      "tests/call-form-matrix.js.test.ts": "",
      "tests/call-form-matrix.ts.test.ts": "",
    });
    expect([...selected.keys()]).toEqual(["tests/languages/javascript.test.ts", "tests/call-form-matrix.js.test.ts"]);
  });

  it.each(["src/indexer/scope.ts", "src/graphs/build.ts", "src/util/resolution/files.ts", "src/native/runtime.ts"])(
    "backs %s with the shared consumer core",
    (file) => {
      const consumers = [
        "tests/goto.test.ts",
        "tests/references.test.ts",
        "tests/native-semantic-parity.test.ts",
        "tests/scope-node-tables.test.ts",
        "tests/source-structure.test.ts",
        "tests/cross-consumer-agreement.test.ts",
        "tests/receiver-ownership.test.ts",
        "tests/workspace-symbols.test.ts",
        "tests/type-hierarchy-language-parity.test.ts",
        "tests/declaration-order-visibility.test.ts",
        "tests/import-language-extensions.test.ts",
        "tests/reference-coverage-unresolved-uses.test.ts",
        "tests/edge-corpus.test.ts",
      ];
      const sources = Object.fromEntries([...consumers, otherTest].map((test) => [test, ""]));
      expect([...select([file], sources).selected]).toEqual(consumers.map((test) => [test, `consumer core: ${file}`]));
    },
  );

  it("selects the suites that run every fixture project when a project changes", () => {
    const shadow = "tests/detailed-graph-shadow-projects.test.ts";
    const corpus = "tests/edge-corpus.test.ts";
    const sources = { [shadow]: "", [corpus]: "", [otherTest]: "" };
    expect([...select(["tests/edge-corpus/toy/main.txt"], sources).selected.keys()].sort()).toEqual([shadow, corpus]);
    expect([...select(["tests/samples/toy/main.txt"], sources).selected.keys()]).toEqual([shadow]);
    expect(select(["tests/fixtures/toy/main.txt"], sources).selected.size).toBe(0);
  });

  it("checks graph delta for scope changes, not for every indexer change", () => {
    const delta = "tests/graph-delta.test.ts";
    const sources = { [delta]: "", [otherTest]: "" };
    expect([...select(["src/indexer/scope-nodes.ts"], sources).selected]).toEqual([
      [delta, "scope delta oracle: src/indexer/scope-nodes.ts"],
    ]);
    expect(select(["src/indexer/file-discovery.ts"], sources).selected.size).toBe(0);
  });

  describe("language-named suites that reach language code through the public entry point", () => {
    const swiftSuite = "tests/swift-call-shapes.test.ts";
    const csharpSuite = "tests/csharp-discard-recovery.test.ts";
    const sources = {
      [swiftSuite]: 'import { buildProjectIndex } from "@lzehrung/codegraph";',
      [csharpSuite]: 'import { buildProjectIndex } from "@lzehrung/codegraph";',
      "tests/swift.test.ts": "",
      "tests/go-workspace-resolution.test.ts": "",
      "tests/c-family-declaration-use.test.ts": "",
      "tests/jvm-tree.test.ts": "",
      "tests/kotlin-lambda-receiver.test.ts": "",
      "tests/python-forms.test.ts": "",
      "tests/ts-paths-workspace.test.ts": "",
      "tests/typescript-javascript-navigation.test.ts": "",
      "tests/swiftness.test.ts": "",
      "tests/gopher-cache.test.ts": "",
      "tests/call-forms.test.ts": "",
      "tests/package-swift.test.ts": "",
      [otherTest]: "",
    };
    const names = (changed: string[]) => [...select(changed, sources).selected.keys()].sort();

    it("selects the suites named for a language when its definition changes", () => {
      expect([...select(["src/languages/definitions/swift.ts"], sources).selected]).toEqual([
        [swiftSuite, "language test (swift): src/languages/definitions/swift.ts"],
        ["tests/swift.test.ts", "language test (swift): src/languages/definitions/swift.ts"],
      ]);
    });

    it("selects the suites named for a language when its scope policy changes", () => {
      const policy = "src/indexer/scope-binding-policies/csharp-binding.ts";
      expect([...select([policy], sources).selected]).toEqual([[csharpSuite, `language test (csharp): ${policy}`]]);
    });

    it("selects every language's suites for a shared scope file", () => {
      const scope = "src/indexer/scope-nodes.ts";
      const { selected } = select([scope], sources);
      expect(selected.get(swiftSuite)).toBe(`language test (swift): ${scope}`);
      expect(selected.get(csharpSuite)).toBe(`language test (csharp): ${scope}`);
      expect(names([scope])).toEqual([
        "tests/c-family-declaration-use.test.ts",
        csharpSuite,
        "tests/go-workspace-resolution.test.ts",
        "tests/jvm-tree.test.ts",
        "tests/kotlin-lambda-receiver.test.ts",
        "tests/python-forms.test.ts",
        swiftSuite,
        "tests/swift.test.ts",
        "tests/ts-paths-workspace.test.ts",
        "tests/typescript-javascript-navigation.test.ts",
      ]);
    });

    it("keeps a language's change away from other languages' suites", () => {
      expect(names(["src/languages/definitions/go.ts"])).toEqual(["tests/go-workspace-resolution.test.ts"]);
      expect(names(["src/util/resolution/go.ts"])).toEqual(["tests/go-workspace-resolution.test.ts"]);
      expect(names(["src/indexer/scope-binding-policies/go-binding.ts"])).toEqual([
        "tests/go-workspace-resolution.test.ts",
      ]);
    });

    it("keeps a change in another shared indexer file away from every language suite", () => {
      expect(names(["src/indexer/file-discovery.ts"])).toEqual([]);
    });

    it("does not select language suites for documentation or for a test-only change", () => {
      expect(names(["docs/language-parity.md", "README.md", "src/languages/README.md"])).toEqual([]);
      expect(names(["tests/fixtures/swift/sample.swift"])).toEqual([]);
    });

    it("selects suites named for an alias of the changed language", () => {
      expect(names(["src/languages/definitions/java.ts"])).toEqual(["tests/jvm-tree.test.ts"]);
      expect(names(["src/languages/definitions/kotlin.ts"])).toEqual([
        "tests/jvm-tree.test.ts",
        "tests/kotlin-lambda-receiver.test.ts",
      ]);
      expect(names(["src/languages/definitions/js-family.ts"])).toEqual([
        "tests/ts-paths-workspace.test.ts",
        "tests/typescript-javascript-navigation.test.ts",
      ]);
      expect(names(["src/languages/definitions/c.ts"])).toEqual(["tests/c-family-declaration-use.test.ts"]);
    });
  });

  it.each(["src/native/runtime.ts", "scripts/run-native-required-tests.mjs"])(
    "selects native-required suites but not unrelated tests for %s",
    (file) => {
      const plan = select([file], {
        "tests/duplicates.test.ts": "",
        "tests/native-cache-windows.test.ts": "",
        [otherTest]: "",
      });
      expect(plan.full).toBe(false);
      expect([...plan.selected]).toEqual([
        ["tests/native-cache-windows.test.ts", `native suite: ${file}`],
        ["tests/duplicates.test.ts", `native suite: ${file}`],
      ]);
    },
  );

  it.each([
    ["vitest.config.ts", "test runner config"],
    ["package-lock.json", "dependency lockfile"],
    ["packages/codegraph-native/src/runtime.rs", "native package"],
  ])("falls back for %s", (file, reason) => {
    const { full, selected } = select([file], { [otherTest]: "" });
    expect(full).toBe(true);
    expect(selected.get(otherTest)).toBe(`${reason}: ${file}`);
  });

  it.each(["package.json", "packages/codegraph-core/package.json"])(
    "falls back on dependency changes in %s but not script edits or key reordering",
    (file) => {
      const base = { [file]: '{"devDependencies":{"a":"1","b":"2"}}' };
      const changed = { [otherTest]: "", [file]: '{"devDependencies":{"a":"1","b":"3"}}' };
      const unchanged = {
        [otherTest]: "",
        [file]: '{"scripts":{"check":"node check"},"devDependencies":{"b":"2","a":"1"}}',
      };
      expect(select([file], changed, base).selected.get(otherTest)).toBe(`package dependencies: ${file}`);
      expect(select([file], unchanged, base)).toEqual({ full: false, selected: new Map() });
    },
  );
});
