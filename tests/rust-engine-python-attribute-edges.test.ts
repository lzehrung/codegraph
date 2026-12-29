import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  type ProjectIndex,
} from "../src/index.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

afterEach(() => vi.unstubAllEnvs());

it("links proven Python attribute uses without treating calls or direct local fields as reads", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  const root = await createTempProjectRoot("cg-python-attribute-edges-", [
    {
      path: "owner.py",
      contents: `class App:
    level = 1
    def __init__(self): self.name = "old"
    @property
    def title(self) -> str: return "title"
    def run(self): pass
`,
    },
    { path: "consumer.py", contents: "" },
  ]);
  const build = { logLevel: "silent", cacheStrict: false, useNativeWorkers: false, threads: 1 } as const;
  const verify = async (index: ProjectIndex, member: string) => {
    for (const membersOnly of [false, true]) {
      const graph = await buildSymbolGraphDetailed(index, { logLevel: "silent", membersOnly });
      const edges = graph.edges.flatMap(({ from, to, label, site }) => {
        if (label !== "uses" && label !== "calls") return [];
        const source = graph.nodes.get(from)?.name;
        const target = graph.nodes.get(to)?.name;
        return target === "App" ? [] : [`${source} ${label} ${target} ${site?.range.start.line}`];
      });
      expect(edges.sort()).toEqual(
        [
          `read uses ${member} 7`,
          "prop uses title 8",
          "method uses run 9",
          "call calls run 10",
          "write uses name 11",
          "write_level uses level 12",
          "nested uses local_level 15",
          "conditional uses title 22",
        ].sort(),
      );
    }
  };
  for (const member of ["name", "level", "name"]) {
    await fs.writeFile(
      path.join(root, "consumer.py"),
      `from owner import App
class Local:
    local_level = 2
class Consumer:
    def __init__(self, app: App, local: Local):
        self.app = app; self.local = local
    def read(self): return self.app.${member}
    def prop(self): return self.app.title
    def method(self): return self.app.run
    def call(self): return self.app.run()
    def write(self): self.app.name = "new"
    def write_level(self): self.app.level += 1
    def own(self): return self.app
    def unknown(self, other): return other.name
    def nested(self): return self.local.local_level
try:
    from outside import Parent
except ImportError:
    from owner import App as Parent
class Derived(Parent): pass
def conditional(value: Derived):
    return value.title
`,
    );
    await verify(await buildProjectIndexIncremental(root, { ...build, cache: "disk" }), member);
    await verify(await buildProjectIndex(root, { ...build, cache: "off" }), member);
  }
});
