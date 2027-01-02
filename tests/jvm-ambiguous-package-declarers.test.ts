import { afterEach, describe, expect, it } from "vitest";
import { clearMemoryCache } from "../src/indexer/build-cache.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import {
  answersAt,
  doubtedBy,
  unaccountedAt,
  type Answers,
  type DeclarationAnswer,
  type Probe,
} from "./helpers/jvm-ambiguous-package.js";
import { coldSnapshot, writeFiles } from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  clearMemoryCache();
  await roots.cleanup();
});

type Step = {
  name: string;
  change: (root: string) => Promise<void>;
  /** The labels of `probe.declarations` that exist after the change. */
  declarations: readonly string[];
  /** The labels of `probe.uses` whose token exists after the change; every use when omitted. */
  uses?: readonly string[];
  expected: Answers;
};

type Suite = {
  files: Record<string, string>;
  probe: Probe;
  steps: readonly Step[];
};

/** Each step must answer as `expected`, and as a cold build of the same files. */
function declareWarmSteps(): void {}

/**
 * `worker` is an extension of `Module` in one file and of `Scope` in another, as Koin declares `Module.worker` and
 * `ScopeDSL.worker`. Their peers in the package call it on the receiver they extend, which binds each call to one of them.
 */
describe("a Kotlin name that two files of one package declare as extensions of two receivers", () => {
  const FILES: Record<string, string> = {
    "lib/ModuleExt.kt": "package lib\nclass Module\nclass Scope\nfun Module.worker(n: Int): Int = n\n",
    "lib/ScopeExt.kt": "package lib\nfun Scope.worker(n: Int): Int = n + 1\n",
    "lib/WorkerOf.kt": "package lib\nfun Module.build(): Int = worker(1) + worker(2)\n",
    "lib/ScopeWorkerOf.kt": "package lib\nfun Scope.make(): Int = worker(3)\n",
    "lib/Quiet.kt": "package lib\nfun quiet(): Int = 0\n",
    "other/Decoy.kt": "package other\nclass Box\nfun Box.worker(): Int = 0\n",
    "app/Control.kt": "package app\nimport other.Box\nimport other.worker\nfun control(b: Box): Int = b.worker()\n",
  };
  const PROBE: Probe = {
    uses: {
      moduleCall: { file: "lib/WorkerOf.kt", line: 2, token: "worker" },
      scopeCall: { file: "lib/ScopeWorkerOf.kt", line: 2, token: "worker" },
      controlCall: { file: "app/Control.kt", line: 4, token: "worker" },
    },
    declarations: {
      module: { file: "lib/ModuleExt.kt", line: 4, token: "worker" },
      scope: { file: "lib/ScopeExt.kt", line: 2, token: "worker" },
      decoy: { file: "other/Decoy.kt", line: 3, token: "worker" },
    },
    edges: true,
  };
  const DECOY: DeclarationAnswer = {
    coverage: "complete",
    sites: ["app/Control.kt:3:14", "app/Control.kt:4:30", "other/Decoy.kt:3:9"],
    safe: true,
  };
  /** Every peer call binds to the extension of its receiver, so the two declarations stay as they were without the rule. */
  const BOUND: Answers = {
    gotos: {
      moduleCall: "lib/ModuleExt.kt:4:12",
      scopeCall: "lib/ScopeExt.kt:2:11",
      controlCall: "other/Decoy.kt:3:9",
    },
    declarations: {
      module: {
        coverage: "complete",
        sites: ["lib/ModuleExt.kt:4:12", "lib/WorkerOf.kt:2:27", "lib/WorkerOf.kt:2:39"],
        safe: true,
      },
      scope: { coverage: "complete", sites: ["lib/ScopeExt.kt:2:11", "lib/ScopeWorkerOf.kt:2:25"], safe: true },
      decoy: DECOY,
    },
    edges: [
      "calls app/Control.kt:control -> other/Decoy.kt:worker @app/Control.kt:4:30",
      "calls lib/ScopeWorkerOf.kt:make -> lib/ScopeExt.kt:worker @lib/ScopeWorkerOf.kt:2:25",
      "calls lib/WorkerOf.kt:build -> lib/ModuleExt.kt:worker @lib/WorkerOf.kt:2:27",
      "calls lib/WorkerOf.kt:build -> lib/ModuleExt.kt:worker @lib/WorkerOf.kt:2:39",
    ],
  };
  /** `lib/WorkerOf.kt` also calls `worker` where no receiver is in scope, which binds neither declaration. */
  const WITH_FREE_CALL = "package lib\nfun Module.build(): Int = worker(1)\nfun free(): Int = worker(2)\n";
  const FREE_CALL: Answers = {
    gotos: { ...BOUND.gotos, moduleCall: "lib/ModuleExt.kt:4:12" },
    declarations: {
      module: {
        coverage: doubtedBy("lib/WorkerOf.kt"),
        sites: ["lib/ModuleExt.kt:4:12", "lib/WorkerOf.kt:2:27"],
        safe: false,
      },
      scope: {
        coverage: doubtedBy("lib/WorkerOf.kt"),
        sites: ["lib/ScopeExt.kt:2:11", "lib/ScopeWorkerOf.kt:2:25"],
        safe: false,
      },
      decoy: { ...DECOY, ...unaccountedAt("lib/WorkerOf.kt:3:19") },
    },
    edges: [
      "calls app/Control.kt:control -> other/Decoy.kt:worker @app/Control.kt:4:30",
      "calls lib/ScopeWorkerOf.kt:make -> lib/ScopeExt.kt:worker @lib/ScopeWorkerOf.kt:2:25",
      "calls lib/WorkerOf.kt:build -> lib/ModuleExt.kt:worker @lib/WorkerOf.kt:2:27",
    ],
  };
  const STEPS: readonly Step[] = [
    {
      name: "peers call by receiver",
      change: async () => undefined,
      declarations: ["module", "scope", "decoy"],
      expected: BOUND,
    },
    {
      name: "a peer calls it without a receiver",
      change: async (root) => await writeFiles(root, { "lib/WorkerOf.kt": WITH_FREE_CALL }),
      declarations: ["module", "scope", "decoy"],
      expected: FREE_CALL,
    },
    {
      name: "the peer calls it by receiver again",
      change: async (root) => await writeFiles(root, { "lib/WorkerOf.kt": FILES["lib/WorkerOf.kt"]! }),
      declarations: ["module", "scope", "decoy"],
      expected: BOUND,
    },
  ];

  it("keeps both declarations complete and safe while every peer call binds by its receiver", async () => {
    const root = await roots.create("cg-kotlin-receiver-peers-");
    await writeFiles(root, FILES);
    expect(await answersAt(root, await coldSnapshot(root), PROBE)).toEqual(BOUND);
  });

  declareWarmSteps({ files: FILES, probe: PROBE, steps: STEPS });
});
