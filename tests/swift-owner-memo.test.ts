import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { buildDetailedGraphWithReuse, type DetailedGraphState } from "../src/graphs/detailed-graph-reuse.js";
import { detailedGraphRecords } from "../src/graphs/detailed-graph-shadow.js";
import { buildProjectIndex, buildProjectIndexIncremental, goToDefinition, type ProjectIndex } from "../src/index.js";
import { closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { enableDependencyRecording } from "../src/indexer/dependency-recorder.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { coldSnapshot, detailedEdges, requestAt, siteOf, snapshotOf, writeFiles } from "./helpers/warm-builds.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

const roots = createTempRootRegistry();
afterEach(() => roots.cleanup());

it.each(["memory", "disk"] as const)("refreshes Swift owners on %s builds", async (cache) => {
  useTypeScriptEngine("detailed graph units");
  const root = await roots.create("cg-swift-owner-memo-");
  const cacheDir = await roots.create("cg-swift-owner-cache-");
  const options = { cache, cacheDir, threads: 1, logLevel: "silent" } as const;
  const extension = "extension Subject { func extra() {} }\n";
  await writeFiles(root, {
    "Extension.swift": "extension Subject {}\n",
    "Base.swift": "class Base: First {}\n",
    "First.swift": "class First { func inherited() {} }\n",
    "Second.swift": "class Second { func inherited() {} }\n",
    "Other.swift": "class Other { func extra() {}; func aliased() {} }\n",
    "Subject.swift": "class Subject: Base, P { func aliased() {} }\n",
    "Alias.swift": "typealias Alias = Subject\n",
    "Protocol.swift": "protocol P {}\nextension P { func viaProtocol() {} }\n",
    "Use.swift": [
      "func exercise(_ subject: Subject, _ alias: Alias) {",
      "  subject.extra()",
      "  subject.inherited()",
      "  alias.aliased()",
      "  subject.viaProtocol()",
      "}\n",
    ].join("\n"),
    "unchanged.ts": "export function unchanged() {}\n",
    "unrelated.py": "def unrelated():\n    return 1\n",
  });
  const tokens = ["extra", "inherited", "aliased", "viaProtocol"] as const;
  const uses = await Promise.all(tokens.map((token, i) => requestAt(root, { file: "Use.swift", line: i + 2, token })));
  const answers = async (index: ProjectIndex): Promise<string[]> => {
    const found = await Promise.all(uses.map((use) => goToDefinition(index, use)));
    return found.map((answer) =>
      answer.status === "ok" ? siteOf(root, answer.definition.file, answer.definition.range) : answer.status,
    );
  };

  let state: DetailedGraphState | undefined;
  try {
    for (const [phase, file, edit, hasExtension, base, alias, protocol] of [
      ["original", "Extension.swift", "extension Subject {}\n", false, "First.swift", "Subject.swift", true],
      ["add extension member", "Extension.swift", extension, true, "First.swift", "Subject.swift", true],
      ["change base class", "Base.swift", "class Base: Second {}\n", true, "Second.swift", "Subject.swift", true],
      [
        "remove extension member",
        "Extension.swift",
        "extension Subject {}\n",
        false,
        "Second.swift",
        "Subject.swift",
        true,
      ],
      ["re-add extension member", "Extension.swift", extension, true, "Second.swift", "Subject.swift", true],
      ["delete extension file", "Extension.swift", null, false, "Second.swift", "Subject.swift", true],
      ["restore extension file", "Extension.swift", extension, true, "Second.swift", "Subject.swift", true],
      ["retarget typealias", "Alias.swift", "typealias Alias = Other\n", true, "Second.swift", "Other.swift", true],
      ["restore typealias", "Alias.swift", "typealias Alias = Subject\n", true, "Second.swift", "Subject.swift", true],
      [
        "rename protocol",
        "Protocol.swift",
        "protocol Q {}\nextension P { func viaProtocol() {} }\n",
        true,
        "Second.swift",
        "Subject.swift",
        false,
      ],
      [
        "restore protocol",
        "Protocol.swift",
        "protocol P {}\nextension P { func viaProtocol() {} }\n",
        true,
        "Second.swift",
        "Subject.swift",
        true,
      ],
    ] as const) {
      if (edit === null) await fs.unlink(path.join(root, file));
      else await writeFiles(root, { [file]: edit });

      const cold = await coldSnapshot(root);
      const expected = await answers(cold.index);
      const targets = [
        hasExtension ? "Extension.swift" : undefined,
        base,
        alias,
        protocol ? "Protocol.swift" : undefined,
      ];
      const positions = await Promise.all(
        targets.map(
          (target, i) => target && requestAt(root, { file: target, line: i === 3 ? 2 : 1, token: tokens[i]! }),
        ),
      );
      expect(expected, phase).toEqual(
        positions.map((position, i) => (position ? `${targets[i]}:${position.line}:${position.column}` : "not_found")),
      );
      const expectedCalls = targets.flatMap((target, i) => {
        const use = uses[i]!;
        return target ? [`Use.swift:exercise -> ${target}:${tokens[i]} @Use.swift:${use.line}:${use.column}`] : [];
      });
      expectedCalls.sort();
      expect(detailedEdges(root, cold.symbolGraph, "calls"), phase).toEqual(expectedCalls);

      const warm = await buildProjectIndexIncremental(root, options);
      enableDependencyRecording(warm);
      const result = await buildDetailedGraphWithReuse(warm, state, { shadow: true, logLevel: "silent" });
      if (state) {
        expect(result.shadow, phase).toMatchObject({ mode: "incremental", match: true, keySetMismatches: 0 });
        expect(result.shadow?.unitsReused, phase).toBeGreaterThan(0);
      }
      state = result.state;
      expect(detailedGraphRecords(result.graph), phase).toEqual(detailedGraphRecords(cold.symbolGraph));
      expect(await answers(warm), phase).toEqual(expected);
      if (cache === "disk") {
        closeDiskCacheDatabase(root, options);
        const reopened = await snapshotOf(root, await buildProjectIndex(root, options));
        expect(await answers(reopened.index), phase).toEqual(expected);
        expect(detailedGraphRecords(reopened.symbolGraph), phase).toEqual(detailedGraphRecords(cold.symbolGraph));
      }
    }
  } finally {
    if (cache === "disk") closeDiskCacheDatabase(root, options);
  }
});
