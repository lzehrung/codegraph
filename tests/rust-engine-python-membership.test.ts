import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  goToDefinition,
} from "../src/index.js";
import { mkTmpDir } from "./helpers/filesystem.js";

const CLASS = `
class Owner:
    attribute = 1

    @staticmethod
    def METHOD(value):
        def nested(): return value
        return nested()

    @classmethod
    def factory(cls, value): return cls()

    @property
    def prop(self): return 1

    @unknown
    def wrapped(self): return 1

    def ordinary(self): return 1
`;

const CALLS = "from owner import Owner\nOwner.METHOD(1)\nOwner.factory(1)\n";

afterEach(() => vi.unstubAllEnvs());

it("owns the Python class's declared functions without treating static and class methods as unbound", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  const root = await mkTmpDir("cg-rust-python-membership-");
  const options = { logLevel: "silent", cacheStrict: false } as const;
  const useFile = path.join(root, "user.py");
  for (const method of ["make", "build", "make"]) {
    await fsp.writeFile(path.join(root, "owner.py"), CLASS.replace("METHOD", method));
    await fsp.writeFile(useFile, CALLS.replace("METHOD", method));
    for (const cache of ["off", "disk", "disk"] as const) {
      const index = await (cache === "off" ? buildProjectIndex : buildProjectIndexIncremental)(root, {
        ...options,
        cache,
      });
      const graph = await buildSymbolGraphDetailed(index, { logLevel: "silent" });
      const memberships = graph.edges
        .filter(({ label }) => label === "member_of")
        .map(({ from, to }) => `${graph.nodes.get(from)?.name}->${graph.nodes.get(to)?.name}`);
      expect(memberships.sort()).toEqual(
        [method, "factory", "prop", "wrapped", "ordinary"].map((name) => `${name}->Owner`).sort(),
      );
      for (const [line, name, kind] of [
        [2, method, "static-method"],
        [3, "factory", "class-method"],
      ] as const) {
        const found = await goToDefinition(index, { file: useFile, line, column: 7 });
        expect(found).toMatchObject({
          status: "ok",
          definition: { localName: name, callable: { kind, arity: { minArgs: 1, maxArgs: 1 } } },
        });
      }
    }
  }
});
