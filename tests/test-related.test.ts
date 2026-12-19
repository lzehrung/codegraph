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

  it("includes only one src hop after direct imports", () => {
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
    expect([...selected]).toEqual([
      ["tests/direct.test.ts", `direct import: ${leaf}`],
      ["tests/one.test.ts", `source import via src/near.ts: ${leaf}`],
    ]);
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
        "tests/edge-corpus.test.ts",
      ];
      const sources = Object.fromEntries([...consumers, otherTest].map((test) => [test, ""]));
      expect([...select([file], sources).selected]).toEqual(consumers.map((test) => [test, `consumer core: ${file}`]));
    },
  );

  it("checks graph delta for scope changes, not for every indexer change", () => {
    const delta = "tests/graph-delta.test.ts";
    const sources = { [delta]: "", [otherTest]: "" };
    expect([...select(["src/indexer/scope-nodes.ts"], sources).selected]).toEqual([
      [delta, "scope delta oracle: src/indexer/scope-nodes.ts"],
    ]);
    expect(select(["src/indexer/file-discovery.ts"], sources).selected.size).toBe(0);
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
