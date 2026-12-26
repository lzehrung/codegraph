import { it } from "vitest";
import { ask, runJourney, runOverlapJourney } from "./helpers/session-journey.js";

it("Two overlapping updates and a rejected publication", async () => {
  await runOverlapJourney();
}, 40_000);

it("CLI reopens after a changed declaration", async () => {
  const surface = "export function reading() { return 1; }\n";
  const probe = (line: number) => [
    ask("goto", "reader.ts:2:1", `function reading @ values.ts:${line}:17`),
    ask("refs", `values.ts:${line}:17`, "coverage:complete", "reader.ts:1:10", "reader.ts:2:1", `values.ts:${line}:17`),
    ask("search", "reading", `values.ts:${line}:17`),
  ];
  await runJourney({
    files: { "values.ts": surface, "reader.ts": 'import { reading } from "./values";\nreading();\n' },
    families: { js: { files: 2 } },
    steps: [
      { name: "prime disk cache", ask: probe(1) },
      {
        name: "changed declaration on reopen",
        write: { "values.ts": `// moved\n${surface}` },
        reopen: true,
        ask: probe(2),
      },
    ],
  });
}, 30_000);

it("No family reads the project's files", async () => {
  await runJourney({
    files: { "plain.unknown": "function absent() {}\n" },
    families: {},
    steps: [
      {
        name: "no routable files",
        ask: [ask("search", "absent"), ask("goto", "plain.unknown:1:10", "not_found"), ask("impact", "WORKTREE")],
      },
      {
        name: "unsupported file after reopen",
        reopen: true,
        write: { "plain.unknown": "function alsoAbsent() {}\n" },
        ask: [
          ask("search", "alsoAbsent"),
          ask("goto", "plain.unknown:1:10", "not_found"),
          ask("impact", "WORKTREE", "changed:plain.unknown"),
        ],
      },
    ],
  });
}, 25_000);
