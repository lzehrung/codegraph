import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentSession, type AgentProjectSnapshot } from "../src/agent/session.js";
import { detailedSymbolGraphSnapshotPath } from "../src/indexer/build-cache/detailed-graph-snapshot.js";
import { setResolverEnvironmentLimitsForTests } from "../src/indexer/build-cache/resolver-environment.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import {
  WARM_BUILDS,
  bindings,
  coldSnapshot,
  detailedEdges,
  edges,
  probeAnswers,
  warmMatchingCold,
  writeFiles,
  type ProbeSites,
  type ProbedAnswers,
} from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  await roots.cleanup();
});

const SETTINGS = { threads: 1, logLevel: "silent" } as const;

const MATH =
  "export function add(a: number, b: number): number {\n  return a + b;\n}\n\n" +
  "export function sub(a: number, b: number): number {\n  return a - b;\n}\n";

function json(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function baseConfig(baseUrl: string, target: string): string {
  return json({ compilerOptions: { baseUrl, paths: { "@lib/*": [target] } } });
}

const ALIAS_USER = 'import { sub } from "@lib/math";\n\nexport function diff(): number {\n  return sub(3, 1);\n}\n';
const CHAIN_USER =
  'import { sub } from "@chain/math";\n\nexport function useChain(): number {\n  return sub(2, 1);\n}\n';
const PLAIN_USER =
  'import { sub } from "@plain/math";\n\nexport function usePlain(): number {\n  return sub(2, 1);\n}\n';

/** `tsconfig.json` extends `tsconfig.base.json`; `chain/` extends through two files; `plain/` extends nothing. */
const FILES = {
  "package.json": json({ name: "ext", type: "module" }),
  "tsconfig.json": json({ extends: "./tsconfig.base.json", compilerOptions: {} }),
  "tsconfig.base.json": baseConfig(".", "src/lib/*"),
  "src/lib/math.ts": MATH,
  "src/lib2/math.ts": MATH,
  "src/alias.ts": ALIAS_USER,
  "chain/tsconfig.json": json({ extends: "./mid.json" }),
  "chain/mid.json": json({ extends: "./base.json" }),
  "chain/base.json": json({ compilerOptions: { baseUrl: "..", paths: { "@chain/*": ["src/lib/*"] } } }),
  "chain/use.ts": CHAIN_USER,
  "plain/tsconfig.json": json({ compilerOptions: { baseUrl: ".", paths: { "@plain/*": ["../src/lib/*"] } } }),
  "plain/use.ts": PLAIN_USER,
  "data/settings.json": json({ a: 1 }),
};

const ALIAS_TO_LIB = ["named sub <- @lib/math -> src/lib/math.ts"];
const ALIAS_TO_LIB2 = ["named sub <- @lib/math -> src/lib2/math.ts"];

describe("warm builds follow an edit to a TypeScript config that another config extends", () => {
  it.each(WARM_BUILDS)(
    "resolves an alias through the edited extended config like a cold build ($name)",
    async (warm) => {
      const root = await roots.create("cg-extended-tsconfig-");
      await writeFiles(root, FILES);
      const primed = await warmMatchingCold(warm, root);
      expect(bindings(primed.index, root)["src/alias.ts"]).toEqual(ALIAS_TO_LIB);

      await writeFiles(root, { "tsconfig.base.json": baseConfig(".", "src/lib2/*") });
      const edited = await warmMatchingCold(warm, root);
      expect(bindings(edited.index, root)["src/alias.ts"]).toEqual(ALIAS_TO_LIB2);

      await writeFiles(root, { "tsconfig.base.json": FILES["tsconfig.base.json"] });
      const restored = await warmMatchingCold(warm, root);
      expect(bindings(restored.index, root)["src/alias.ts"]).toEqual(ALIAS_TO_LIB);

      await writeFiles(root, {
        "chain/base.json": json({ compilerOptions: { baseUrl: "..", paths: { "@chain/*": ["src/lib2/*"] } } }),
      });
      const chained = await warmMatchingCold(warm, root);
      expect(bindings(chained.index, root)["chain/use.ts"]).toEqual(["named sub <- @chain/math -> src/lib2/math.ts"]);
    },
  );

  it.each(WARM_BUILDS)("leaves the answers alone for edits that change no resolution ($name)", async (warm) => {
    const root = await roots.create("cg-extended-tsconfig-neutral-");
    await writeFiles(root, FILES);
    await warmMatchingCold(warm, root);

    await writeFiles(root, { "data/settings.json": json({ a: 2 }) });
    const unrelatedJson = await warmMatchingCold(warm, root);
    expect(bindings(unrelatedJson.index, root)["src/alias.ts"]).toEqual(ALIAS_TO_LIB);

    await writeFiles(root, { "tsconfig.base.json": `// a comment\n${FILES["tsconfig.base.json"]}` });
    const commented = await warmMatchingCold(warm, root);
    expect(bindings(commented.index, root)["src/alias.ts"]).toEqual(ALIAS_TO_LIB);

    await writeFiles(root, {
      "plain/tsconfig.json": json({ compilerOptions: { baseUrl: ".", paths: { "@plain/*": ["../src/lib2/*"] } } }),
    });
    const withoutExtends = await warmMatchingCold(warm, root);
    expect(bindings(withoutExtends.index, root)["plain/use.ts"]).toEqual([
      "named sub <- @plain/math -> src/lib2/math.ts",
    ]);
  });

  it.each(WARM_BUILDS)(
    "follows a package-style extends target that is deleted, restored, and installed ($name)",
    async (warm) => {
      const request = "@acme/tsconfig/base.json";
      const target = "node_modules/@acme/tsconfig/base.json";
      const targetConfig = json({ compilerOptions: { baseUrl: "../../..", paths: { "@pkg/*": ["src/lib/*"] } } });
      const root = await roots.create("cg-extended-tsconfig-package-");
      await writeFiles(root, {
        ...FILES,
        "pkg/tsconfig.json": json({ extends: request }),
        "node_modules/@acme/tsconfig/package.json": json({ name: "@acme/tsconfig", version: "1.0.0" }),
        [target]: targetConfig,
        "pkg/use.ts":
          'import { sub } from "@pkg/math";\n\nexport function usePkg(): number {\n  return sub(2, 1);\n}\n',
      });
      const resolved = ["named sub <- @pkg/math -> src/lib/math.ts"];
      expect(bindings((await warmMatchingCold(warm, root)).index, root)["pkg/use.ts"]).toEqual(resolved);

      await fsp.rm(path.join(root, target));
      const deleted = await warmMatchingCold(warm, root);
      expect(bindings(deleted.index, root)["pkg/use.ts"]).not.toEqual(resolved);

      await writeFiles(root, { [target]: targetConfig });
      expect(bindings((await warmMatchingCold(warm, root)).index, root)["pkg/use.ts"]).toEqual(resolved);

      // A request that finds nothing at first, and whose target is installed later.
      await fsp.rm(path.join(root, "node_modules"), { recursive: true });
      await writeFiles(root, { "node_modules/@acme/tsconfig/package.json": json({ name: "@acme/tsconfig" }) });
      expect(bindings((await warmMatchingCold(warm, root)).index, root)["pkg/use.ts"]).not.toEqual(resolved);
      await writeFiles(root, { [target]: targetConfig });
      expect(bindings((await warmMatchingCold(warm, root)).index, root)["pkg/use.ts"]).toEqual(resolved);
    },
  );

  describe("an agent session", () => {
    async function expectSessionMatchesCold(root: string, snapshot: AgentProjectSnapshot): Promise<void> {
      const cold = await coldSnapshot(root);
      expect(bindings(snapshot.index, root)).toEqual(bindings(cold.index, root));
      expect(edges(snapshot.index, root)).toEqual(edges(cold.index, root));
      expect(detailedEdges(root, snapshot.symbolGraph, "calls")).toEqual(
        detailedEdges(root, cold.symbolGraph, "calls"),
      );
    }

    it.each(["disk", "memory"] as const)(
      "refreshes the graph after the extended config is edited (%s cache, freshness check)",
      async (cache) => {
        const root = await roots.create("cg-extended-tsconfig-session-");
        await writeFiles(root, FILES);
        const session = createAgentSession({
          root,
          buildOptions: { ...SETTINGS, cache },
          freshness: { policy: "auto" },
        });
        try {
          const first = await session.loadProject();
          expect(bindings(first.index, root)["src/alias.ts"]).toEqual(ALIAS_TO_LIB);

          await writeFiles(root, { "tsconfig.base.json": baseConfig(".", "src/lib2/*") });
          session.markChanged?.();
          const result = await session.checkFreshness?.();
          expect(result?.state).toBeDefined();
          expect(result?.state).not.toBe("fresh");
          const edited = await session.loadProject();
          expect(bindings(edited.index, root)["src/alias.ts"]).toEqual(ALIAS_TO_LIB2);
          await expectSessionMatchesCold(root, edited);

          await writeFiles(root, { "tsconfig.base.json": FILES["tsconfig.base.json"] });
          session.markChanged?.();
          await session.checkFreshness?.();
          const restored = await session.loadProject();
          expect(bindings(restored.index, root)["src/alias.ts"]).toEqual(ALIAS_TO_LIB);
          await expectSessionMatchesCold(root, restored);
        } finally {
          session.invalidate();
        }
      },
    );

    // The two declarations that `@lib/math` can reach. `chain/` and `plain/` import `sub` through configs that the edit leaves alone.
    const ALIAS_PROBE: ProbeSites = {
      uses: [
        { file: "src/alias.ts", line: 1, token: "sub" },
        { file: "src/alias.ts", line: 4, token: "sub" },
      ],
      declarations: [
        { file: "src/lib/math.ts", line: 5, token: "sub" },
        { file: "src/lib2/math.ts", line: 5, token: "sub" },
      ],
      rename: true,
    };

    /** What every consumer answers when `@lib/math` goes to `target`. */
    function aliasConsumerAnswers(target: "lib" | "lib2"): ProbedAnswers {
      const alias = ["src/alias.ts:1:10", "src/alias.ts:4:10"];
      const others = ["chain/use.ts:1:10", "chain/use.ts:4:10", "plain/use.ts:1:10", "plain/use.ts:4:10"];
      const lib =
        target === "lib" ? [...others, ...alias, "src/lib/math.ts:5:17"] : [...others, "src/lib/math.ts:5:17"];
      const lib2 = target === "lib2" ? [...alias, "src/lib2/math.ts:5:17"] : ["src/lib2/math.ts:5:17"];
      const sites = [lib.sort(), lib2.sort()];
      const reached = `src/${target}/math.ts:5:17`;
      return {
        gotos: [reached, reached],
        references: sites.map((files) => ({ coverage: "complete", sites: files })),
        calls: [
          `src/alias.ts:diff -> src/${target}/math.ts:sub @src/alias.ts:4:10`,
          "chain/use.ts:useChain -> src/lib/math.ts:sub @chain/use.ts:4:10",
          "plain/use.ts:usePlain -> src/lib/math.ts:sub @plain/use.ts:4:10",
        ].sort(),
        renames: sites.map((files) => ({ safe: true, sites: files })),
      };
    }

    it.each(["disk", "memory"] as const)(
      "answers navigation, references, call edges and renames like a cold build after the extended config is edited and restored (%s cache)",
      async (cache) => {
        const root = await roots.create("cg-extended-tsconfig-consumers-");
        await writeFiles(root, FILES);
        const buildOptions = { ...SETTINGS, cache };
        const session = createAgentSession({ root, buildOptions, freshness: { policy: "auto" } });
        const expectAnswers = async (snapshot: AgentProjectSnapshot, target: "lib" | "lib2"): Promise<void> => {
          const answers = await probeAnswers(root, snapshot, ALIAS_PROBE);
          expect(answers).toEqual(aliasConsumerAnswers(target));
          expect(answers).toEqual(await probeAnswers(root, await coldSnapshot(root), ALIAS_PROBE));
        };
        const follow = async (text: string, target: "lib" | "lib2"): Promise<void> => {
          await writeFiles(root, { "tsconfig.base.json": text });
          session.markChanged?.();
          expect((await session.checkFreshness?.())?.state).not.toBe("fresh");
          await expectAnswers(await session.loadProject(), target);
        };
        try {
          await expectAnswers(await session.loadProject(), "lib");
          await follow(baseConfig(".", "src/lib2/*"), "lib2");
          if (cache === "disk") {
            const reopened = createAgentSession({ root, buildOptions, freshness: { policy: "auto" } });
            try {
              await expectAnswers(await reopened.loadProject(), "lib2");
            } finally {
              reopened.invalidate();
            }
          }
          await follow(FILES["tsconfig.base.json"], "lib");
        } finally {
          session.invalidate();
        }
      },
    );

    it("rebuilds from the disk cache after an invalidation with the extended config edited", async () => {
      const root = await roots.create("cg-extended-tsconfig-invalidate-");
      await writeFiles(root, FILES);
      const session = createAgentSession({
        root,
        buildOptions: { ...SETTINGS, cache: "disk" },
        freshness: { policy: "manual" },
      });
      try {
        await session.loadProject();
        await writeFiles(root, { "tsconfig.base.json": baseConfig(".", "src/lib2/*") });
        session.invalidate();
        const edited = await session.loadProject();
        expect(bindings(edited.index, root)["src/alias.ts"]).toEqual(ALIAS_TO_LIB2);
        await expectSessionMatchesCold(root, edited);
      } finally {
        session.invalidate();
      }
    });
  });
});

describe("the detailed graph snapshot of a disk session with node_modules resolution on", () => {
  afterEach(() => {
    setResolverEnvironmentLimitsForTests();
  });

  const buildOptions = { ...SETTINGS, cache: "disk", graph: { resolveNodeModules: true } } as const;

  /** One session over `root`: it loads the project and ends. */
  async function reopen(root: string): Promise<AgentProjectSnapshot> {
    const session = createAgentSession({ root, buildOptions, freshness: { policy: "manual" } });
    try {
      return await session.loadProject();
    } finally {
      session.invalidate();
    }
  }

  /** Backdates the graph snapshot by an hour, so that only a session that writes it moves its modification time. */
  async function backdateGraphSnapshot(root: string): Promise<void> {
    const past = new Date(Date.now() - 60 * 60_000);
    await fsp.utimes(detailedSymbolGraphSnapshotPath(root, buildOptions), past, past);
  }

  async function graphSnapshotRewritten(root: string): Promise<boolean> {
    const { mtimeMs } = await fsp.stat(detailedSymbolGraphSnapshotPath(root, buildOptions));
    return mtimeMs > Date.now() - 30 * 60_000;
  }

  it.each([
    { name: "a fingerprinted installed-package tree", limits: {} },
    { name: "an installed-package tree too large to fingerprint", limits: { nodeModuleRoots: 1 } },
  ])(
    "is reused by a reopen that changes nothing, and rebuilt after the extended config is edited: $name",
    async (setup) => {
      setResolverEnvironmentLimitsForTests(setup.limits);
      const root = await roots.create("cg-extended-tsconfig-graph-snapshot-");
      await writeFiles(root, FILES);
      const first = await reopen(root);
      expect(bindings(first.index, root)["src/alias.ts"]).toEqual(ALIAS_TO_LIB);

      await backdateGraphSnapshot(root);
      const unchanged = await reopen(root);
      expect(bindings(unchanged.index, root)["src/alias.ts"]).toEqual(ALIAS_TO_LIB);
      expect(await graphSnapshotRewritten(root)).toBe(false);

      await writeFiles(root, { "tsconfig.base.json": baseConfig(".", "src/lib2/*") });
      const edited = await reopen(root);
      expect(bindings(edited.index, root)["src/alias.ts"]).toEqual(ALIAS_TO_LIB2);
      expect(await graphSnapshotRewritten(root)).toBe(true);
      const cold = await coldSnapshot(root, { graph: { resolveNodeModules: true } });
      expect(detailedEdges(root, edited.symbolGraph, "calls")).toEqual(detailedEdges(root, cold.symbolGraph, "calls"));
    },
  );
});
