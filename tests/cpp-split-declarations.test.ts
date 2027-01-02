import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createAgentSession } from "../src/agent.js";
import { searchCodegraphWithSession } from "../src/agent/search.js";
import {
  buildSymbolGraphDetailed,
  getUndocumentedApiSurface,
  queryCallHierarchy,
  queryTypeHierarchy,
  resolveSymbolTarget,
} from "../src/index.js";
import type { BuildReport } from "../src/indexer/types.js";
import { PREFERS_RUST } from "./helpers/engine.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { coldSnapshot, probeAnswers, snapshotOf, WARM_BUILDS, writeFiles } from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();
afterAll(() => roots.cleanup());

const SHAPES = {
  "shapes.hpp":
    "/** The size of a box. */\nint area(int width);\nclass Base { };\nclass Box;\nclass Box : public Base { };\nclass Wide;\n",
  "shapes.cpp": '#include "shapes.hpp"\nint area(int width) { return width; }\nclass Wide : public Box { };\n',
  "main.cpp": '#include "shapes.hpp"\nint use() { return area(3); }\n',
  // It has an `area` of its own.
  "other.cpp": "static int area(int width) { return 1; }\nint other() { return area(1); }\n",
};

const BUILD = { cache: "off", threads: 1, logLevel: "silent" } as const;

async function project(files: Record<string, string>): Promise<string> {
  const root = await roots.create("cg-cpp-split-");
  await writeFiles(root, files);
  return root;
}

// Only the Rust engine joins a declaration and its body.
describe.runIf(PREFERS_RUST)("a C or C++ declaration whose body stands in another file", () => {
  it("has one hierarchy from both of its places", async () => {
    const root = await project(SHAPES);
    const { index } = await coldSnapshot(root);
    const graph = await buildSymbolGraphDetailed(index);
    const idOf = (name: string): string => {
      const found = resolveSymbolTarget(index, name);
      if (found.status !== "exact") throw new Error(`${name}: ${found.status}`);
      return found.target.handle;
    };
    const nameOf = (id: string): string | undefined => graph.nodes.get(id)?.name;
    for (const file of ["shapes.hpp", "shapes.cpp"]) {
      const calls = queryCallHierarchy(graph, idOf(`${file}::area`), "incoming");
      if (calls.status !== "ok") throw new Error(calls.reason);
      expect(calls.entries.map(({ symbolId }) => nameOf(symbolId))).toEqual(["use"]);
      expect(calls.targetId).toBe(idOf(`${file}::area`));
      const types = queryTypeHierarchy(graph, idOf(`${file}::Wide`), "super", { depth: 3 });
      if (types.status !== "ok") throw new Error(types.reason);
      expect(types.relations.map(({ targetId }) => nameOf(targetId))).toEqual(["Box", "Base"]);
    }
  });

  it("is found at the same places before and after the graph is there", async () => {
    const root = await project(SHAPES);
    const search = async (isGraphFirst: boolean): Promise<string[]> => {
      const session = createAgentSession({ root, buildOptions: BUILD });
      if (isGraphFirst) await session.loadProject({ symbolGraph: "eager" });
      const found = await searchCodegraphWithSession(session, { root, query: "area", mode: "symbol", limit: 20 });
      return found.results.map(({ handle }) => String(handle)).sort();
    };
    const before = await search(false);
    expect(before).toEqual(["symbol:other.cpp:area:1:12", "symbol:shapes.cpp:area:2:5", "symbol:shapes.hpp:area:2:5"]);
    expect(await search(true)).toEqual(before);
  });

  it("is documented by the comment at any of its places, and listed once without one", async () => {
    const header = { "kit.h": "/** Adds two. */\nint plus_two(int by);\nint plain(int by);\nint half(int by);\n" };
    const body = {
      "kit.c":
        '#include "kit.h"\nint plus_two(int by) { return by + 2; }\nint plain(int by) { return by; }\n/** Halves. */\nint half(int by) { return by / 2; }\n',
    };
    const { index } = await coldSnapshot(await project({ ...header, ...body }));
    const { symbols, coverage } = getUndocumentedApiSurface(index);
    expect(symbols.map(({ file, name }) => `${path.basename(file)} ${name}`)).toEqual(["kit.c plain"]);
    expect(coverage).toEqual({ state: "complete" });
  });
});

describe("a member whose body stands in another file", () => {
  it("does not take the name of another member, from either place", async () => {
    const root = await project({
      "api.hpp": "struct Order {\n  int price();\n  int amount();\n};\nstruct Other { int price(); };\n",
      "api.cpp": '#include "api.hpp"\nint Order::price() { return 2; }\n',
      "use.cpp": '#include "api.hpp"\nint use(Order order) { return order.price(); }\n',
    });
    const snapshot = await coldSnapshot(root);
    for (const [file, line] of [
      ["api.hpp", 2],
      ["api.cpp", 2],
    ] as const) {
      const sites = { uses: [], declarations: [{ file, line, token: "price" }], rename: true };
      const taken = await probeAnswers(root, snapshot, { ...sites, newName: "amount" });
      expect(taken.renames[0]).toMatchObject({ safe: false });
      const free = await probeAnswers(root, snapshot, { ...sites, newName: "cost" });
      expect(free.renames).toEqual([{ safe: true, sites: ["api.cpp:2:12", "api.hpp:2:7", "use.cpp:2:37"] }]);
    }
  });
});

describe.runIf(PREFERS_RUST)("a header that an edit makes C++", () => {
  it.each(WARM_BUILDS)("is read like in a cold build ($name)", async (warm) => {
    const root = await project({
      "kit.h": "int freight(int by);\n",
      "kit.cpp": '#include "kit.h"\nint freight(int by) { return by; }\n',
      "main.cpp": '#include "kit.h"\nint total() { return freight(2); }\n',
    });
    await warm.build(root, { timings: {} });
    await writeFiles(root, { "kit.h": "int freight(int by);\nclass Cart { int quote() { return freight(1); } };\n" });
    const index = await warm.build(root, { timings: {} });
    const sites = {
      uses: [{ file: "kit.h", line: 2, token: "freight" }],
      declarations: [{ file: "kit.h", line: 1, token: "freight" }],
      rename: true,
    };
    const found = await probeAnswers(root, await snapshotOf(root, index), sites);
    expect(found).toEqual(await probeAnswers(root, await coldSnapshot(root), sites));
    expect(found.renames).toEqual([{ safe: true, sites: ["kit.cpp:2:5", "kit.h:1:5", "kit.h:2:35", "main.cpp:2:22"] }]);
  });
});

describe("a header that the project ignores", () => {
  const FILES = {
    ".gitignore": "/src/selected.h\n",
    "src/main.c": '#include "selected.h"\nint call(void) { return selected(); }\n',
    "src/selected.h": "static int selected(void) { return 28; }\n",
  };
  const sites = {
    uses: [{ file: "src/main.c", line: 2, token: "selected" }],
    declarations: [] as { file: string; line: number; token: string }[],
    rename: true,
  };
  // The second one is found from the root of the project.
  const others = ["include/selected.h", "selected.h"];
  it.each(
    others.flatMap((other) =>
      [undefined, ...WARM_BUILDS].map((warm) => ({ other, warm, name: warm?.name ?? "cold build" })),
    ),
  )("comes before $other beside the file that includes it ($name)", async ({ other, warm }) => {
    const root = await project({ ...FILES, [other]: "static int selected(void) { return 14; }\n" });
    const report = (): BuildReport => ({ timings: {} });
    if (warm) await warm.build(root, report());
    const index = await warm?.build(root, report());
    const snapshot = index ? await snapshotOf(root, index) : await coldSnapshot(root);
    const declarations = [{ file: other, line: 1, token: "selected" }];
    const found = await probeAnswers(root, snapshot, { ...sites, declarations });
    expect(found.gotos).toEqual(["not_found"]);
    expect(found.references[0]).toMatchObject({ coverage: "partial", sites: [`${other}:1:12`] });
    expect(found.renames![0]).toMatchObject({ safe: false });
    expect(found.calls).toEqual([]);
  });
});
