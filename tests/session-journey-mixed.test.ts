import { it } from "vitest";
import { isFileIdentityCaseInsensitive } from "../src/util/paths.js";
import { ask, rename, runJourney, type KnownFinding } from "./helpers/session-journey.js";

const INITIAL = "export function joined() { return 1; }\n\n";
const MOVED = `\n${INITIAL.trimEnd()}\n`;
const MTIME = 1_767_225_600;
const source = (name: string, target: string) =>
  `import { joined } from "./${target}";\nexport function ${name}() {\n  return joined();\n}\n`;

function joined(
  file: string,
  line: number,
  staged: boolean,
  peer: "present" | "unreadable" | "absent" = "present",
  baseOnly = false,
) {
  const at = `${file}:${line}:17`;
  const sites = ["caller.ts:1:10", "caller.ts:3:10"];
  const callers = ["caller.ts::caller @ caller.ts:3:10"];
  const coverage = ["coverage:complete"];
  if (peer === "present") {
    sites.push("peer.ts:1:10", "peer.ts:3:10");
    callers.push("peer.ts::peer @ peer.ts:3:10");
  } else if (peer === "unreadable") {
    coverage.splice(0, 1, "coverage:partial", "reason:parser_degraded", "unchecked:peer.ts");
  }
  if (staged) {
    sites.push("staged.ts:1:10", "staged.ts:3:10");
    callers.push("staged.ts::stagedCaller @ staged.ts:3:10");
  }
  return [
    ask("goto", "caller.ts:3:10", `function joined @ ${at}`),
    ask("refs", at, ...coverage, at, ...sites),
    rename(
      `${file}::joined`,
      "renamedJoin",
      ...(peer === "unreadable" ? ["unsafe"] : ["safe", ...[at, ...sites].map((place) => `${place} -> renamedJoin`)]),
    ),
    ask("callers", `${file}::joined`, ...callers),
    ask("search", "joined", at, "decoy.ts:1:33"),
    baseOnly
      ? ask("impact", "HEAD")
      : ask("impact", "STAGED", ...(staged ? ["changed:staged.ts", "impact:staged.ts"] : [])),
    ask("graph", "caller.ts::caller", `${file}::joined @ caller.ts:3:10`),
  ];
}

function mixedGaps(mode: "typescript" | "rust"): KnownFinding[] {
  const step = "edit behind old stamp";
  const cli = {
    step,
    client: "cli",
    kind: "update",
    freshness: "not-reported",
    because: "Disk validation trusts identical Git and stat evidence despite updated bytes.",
  } as const;
  const claimsFresh = { ...cli, kind: "false-fresh", freshness: "fresh" } as const;
  const refs =
    mode === "rust"
      ? ["not_found"]
      : [
          "coverage:partial",
          "reason:unresolved_import",
          "target.ts:2:17",
          "unchecked:caller.ts",
          "unchecked:peer.ts",
          "unchecked:staged.ts",
        ];
  // Elsewhere Git also compares the change time of a file, which nobody can set back.
  const isStaleHere = process.platform === "win32";
  const stale: KnownFinding[] = [
    { ...cli, query: "goto caller.ts:3:10", got: ["function joined @ target.ts:1:17"] },
    { ...cli, query: "refs target.ts:2:17", got: refs },
    { ...claimsFresh, query: "search joined", got: ["decoy.ts:1:33", "target.ts:1:17"] },
    { ...claimsFresh, query: "rename target.ts::joined", got: ["unsafe"] },
  ];
  const findings = isStaleHere ? stale : [];
  if (isFileIdentityCaseInsensitive()) {
    const caseGap = {
      step: "case-only rename",
      because: "The unstaged Git path retakes the old spelling on a case-folding filesystem.",
    };
    for (const question of joined("target.ts", 1, true)) {
      if (question.kind === "callers" || question.kind === "impact") continue;
      const at = question.at.replace("target.ts", "Target.ts");
      findings.push({ ...caseGap, query: `${question.kind} ${at}`, got: question.want });
    }
  }
  return findings;
}

it("Mixed: staged callers, refused reads, case and old timestamps", async () => {
  await runJourney({
    files: {
      "target.ts": INITIAL,
      "caller.ts": source("caller", "target"),
      "peer.ts": source("peer", "target"),
      "decoy.ts": "export function decoy() { const joined = 7; return joined; }\n",
      "notes.py": "def script_note():\n    return 1\n\nscript_note()\n",
      "go.mod": "module example.test/mixed\n\ngo 1.22\n",
      "helper.go": "package mixed\n\nfunc Help() int { return 1 }\nfunc Use() int { return Help() }\n",
    },
    families: { js: { files: 4 }, python: { files: 1, fallback: "unported-family" }, go: { files: 1 } },
    steps: [
      {
        name: "initial graph",
        write: { "target.ts": INITIAL },
        mtime: MTIME,
        ask: [
          ...joined("target.ts", 1, false),
          ask("goto", "helper.go:4:25", "function Help @ helper.go:3:6"),
          ask("goto", "notes.py:4:1", "function script_note @ notes.py:1:5"),
        ],
      },
      {
        name: "staged new caller",
        write: { "staged.ts": source("stagedCaller", "target") },
        stage: "staged.ts",
        ask: joined("target.ts", 1, true),
      },
      { name: "edit behind old stamp", write: { "target.ts": MOVED }, mtime: MTIME, ask: joined("target.ts", 2, true) },
      {
        name: "restore bytes and stamp",
        write: { "target.ts": INITIAL },
        mtime: MTIME,
        reopen: true,
        ask: joined("target.ts", 1, true),
      },
      {
        name: "unreadable peer",
        write: { "peer.ts": source("peer", "target") + "// edited\n" },
        unreadable: "peer.ts",
        ask: joined("target.ts", 1, true, "unreadable"),
      },
      { name: "readable again", write: { "peer.ts": source("peer", "target") }, ask: joined("target.ts", 1, true) },
      {
        name: "case-only rename",
        rename: ["target.ts", "Target.ts"],
        write: {
          "caller.ts": source("caller", "Target"),
          "peer.ts": source("peer", "Target"),
          "staged.ts": source("stagedCaller", "Target"),
        },
        ask: joined("Target.ts", 1, true),
      },
      {
        name: "stage the case-only rename and delete peer",
        write: { "peer.ts": null },
        stage: ["target.ts", "Target.ts"],
        ask: joined("Target.ts", 1, true, "absent", true),
      },
    ],
    findings: mixedGaps,
  });
}, 85_000);
