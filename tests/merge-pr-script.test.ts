import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { getRequiredDistEntries } from "../scripts/ensure-dist-for-tests-lib.mjs";
import { exampleDeclarations } from "../scripts/maintainer/docs-test-inputs.mjs";
import {
  FIXTURE_CHECKS,
  FIXTURE_DOCS,
  classifyConflict,
  parseHeavyArgs,
  parseMergeArgs,
} from "../scripts/maintainer/merge-pr-lib.mjs";
import { firstCodePath } from "../scripts/pr-paths.mjs";
import {
  clearStaleLock,
  inspectLock,
  openLockDatabase,
  processStartTime,
  reportLock,
  runCommand,
  withHeavyLock,
} from "../scripts/maintainer/merge-pr-runtime.mjs";
import { runHeavy } from "../scripts/maintainer/heavy-lock.mjs";
import { mergePr } from "../scripts/maintainer/merge-pr.mjs";

const branch = "tools/error-message";
const title = "Keep the error message";
const main = "a".repeat(40);
const original = "b".repeat(40);
const rebased = "c".repeat(40);
const generated = "d".repeat(40);
const priorRemote = "e".repeat(40);
const completed = [
  { status: "COMPLETED", conclusion: "SUCCESS" },
  { status: "COMPLETED", conclusion: "SKIPPED" },
];
const fragment = "Branch change record: changes/unreleased/example.md (added); compared with origin/main.\n";
const gatePrefix = `> @lzehrung/codegraph@3.8.0 test:affected
 RUN  v4.1.0
`;
const gateFailure = `FAIL  tests/example.test.ts > owner > explicit restart
Error: missing local prerequisite
`;
const gateSummary = ` Test Files 1 failed (1)
      Tests 1 failed (1)
`;

const temporary: string[] = [];
function tempDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-merge-test-"));
  temporary.push(root);
  return root;
}
afterEach(() => {
  for (const root of temporary.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function optionsFor(root: string, ...args: string[]) {
  fs.writeFileSync(path.join(root, "body.md"), "PR description\n");
  const options = parseMergeArgs(
    [
      branch,
      title,
      "body.md",
      "--ci-wait-seconds",
      "0",
      "--release-wait-seconds",
      "0",
      "--lock-wait-seconds",
      "0",
      ...args,
    ],
    {},
    root,
    root,
  );
  if (!options.branch) throw new Error("Expected merge arguments");
  return options;
}

type Check = { status: string; conclusion: string };
type FakeState = {
  conflicts?: string[];
  notRebasing?: boolean;
  finishBaseMoved?: boolean;
  fragment?: string;
  matrixFailed?: boolean;
  matrixSuiteFailed?: boolean;
  committedTreeChanged?: boolean;
  inputsChanged?: boolean;
  staticFails?: boolean;
  gateLog?: string;
  isolatedFails?: boolean;
  dirty?: "initial" | "gate";
  changedFixtureDuringAnswers?: boolean;
  changedDuringStatic?: boolean;
  changedDuringGate?: boolean;
  pushRejected?: boolean;
  checks?: Check[];
  reportedHead?: string;
  releasePages?: string[][];
  releaseFailed?: boolean;
  movedAtMerge?: boolean;
  mergeState?: "OPEN" | "MERGED";
  draft?: boolean;
  ciConflictOnce?: boolean;
  checksPendingOnce?: boolean;
  releasePendingOnce?: boolean;
  paths?: string[];
  pathsAfterRebase?: string[];
  deleted?: string[];
  docsDist?: "fresh" | "stale" | "missing-declarations";
  docFailure?: "prettier" | "site:test" | "site:build" | "docs-test" | "docs:examples" | "docs:examples:check";
  docsFormatChanges?: boolean;
  exampleScript?: boolean;
  markers?: "present" | "removed";
};

function fixture(state: FakeState = {}, ...flags: string[]) {
  const root = tempDir();
  const options = optionsFor(root, ...flags);
  const paths = state.paths ?? ["src/feature.ts"];
  const afterRebase = state.pathsAfterRebase ?? paths;
  const commitSeconds = 1_800_000_000;
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      scripts: state.exampleScript
        ? { "docs:examples": "node scripts/example-write.mjs", "docs:examples:check": "node scripts/example-check.mjs" }
        : {},
    }),
  );
  fs.utimesSync(path.join(root, "package.json"), commitSeconds - 10, commitSeconds - 10);
  for (const name of new Set([...paths, ...afterRebase])) {
    if (state.deleted?.includes(name)) continue;
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const markdown = state.markers === "present" ? "<!-- example:sample:start -->\n<!-- example:sample:end -->\n" : "";
    fs.writeFileSync(file, `${markdown}Example\n`);
  }
  const declared = Object.values(exampleDeclarations).flat();
  if (state.docsDist) {
    const entries = getRequiredDistEntries(root);
    const required = state.docsDist === "missing-declarations" ? declared.slice(1) : declared;
    const mtime = state.docsDist === "stale" ? commitSeconds - 5 : commitSeconds + 5;
    for (const file of [...entries, ...required.map((entry) => path.join(root, entry))]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "");
      fs.utimesSync(file, mtime, mtime);
    }
  }
  let head = original;
  let remote = priorRemote;
  let amended = false;
  let treeWrites = 0;
  let dirty = state.dirty === "initial";
  let changedFixtureDoc = false;
  let merged = false;
  let pushes = 0;
  let gated = 0;
  let rebases = 0;
  let ciPolls = 0;
  let releasePolls = 0;
  let pendingConflicts: string[] = [];
  let mainCopied: string[] = [];
  const attempted: string[] = [];
  const isolatedNative: (string | undefined)[] = [];
  const uploads: string[] = [];
  const notifications: string[] = [];
  const result = (stdout = "", status = 0, stderr = "") => ({ stdout, stderr, status });
  const json = (value: object) => result(JSON.stringify(value));
  const count = (prefix: string) => attempted.filter((entry) => entry.startsWith(prefix)).length;
  let docsPrettierDirty = Boolean(state.docsFormatChanges);

  function git(args: string[]) {
    switch (args[0]) {
      case "rev-parse": {
        if (args[1] === "--show-prefix") return result();
        if (args[1] === "--git-path") return result(args[2]);
        if (args[1].endsWith("^{tree}")) {
          if (state.committedTreeChanged) return result(original);
          return result(state.docsFormatChanges ? rebased : generated);
        }
        return result(args[1] === "HEAD" ? head : main);
      }
      case "write-tree":
        return result(++treeWrites % 2 ? rebased : generated);
      case "show":
        if (args.includes("--format=%ct")) return result(String(commitSeconds));
        throw new Error(`Unexpected git ${args.join(" ")}`);
      case "check-ref-format":
      case "fetch":
      case "reset":
      case "add":
      case "branch":
        return result();
      case "symbolic-ref":
        return result(`refs/heads/${branch}\n`);
      case "status":
        if (changedFixtureDoc) return result(` M ${FIXTURE_DOCS[0]}\0`);
        return result(dirty ? " M unrelated.txt\0" : "");
      case "ls-remote":
        return result(`${remote}\trefs/heads/${branch}\n`);
      case "merge-base":
        return result(state.finishBaseMoved ? priorRemote : main);
      case "commit":
        if (args.includes("--amend")) {
          amended = true;
          head = rebases === 1 ? generated : "f".repeat(40);
        }
        return result();
      case "diff":
        if (args.includes("--diff-filter=U")) return result(pendingConflicts.join("\0"));
        if (args.includes("--name-only")) {
          const files = rebases ? afterRebase : paths;
          const current = args.includes("--diff-filter=d")
            ? files.filter((file) => !state.deleted?.includes(file))
            : files;
          return result(current.length ? `${current.join("\0")}\0` : "");
        }
        if (args.includes("packages/codegraph-native")) return result();
        if (args.some((arg) => arg.startsWith(":(exclude)"))) return result("", state.inputsChanged ? 1 : 0);
        if (args.includes("--cached") && state.paths && !state.docsFormatChanges) return result();
        if (args.includes("--cached") && state.docsFormatChanges) {
          const status = docsPrettierDirty ? 1 : 0;
          docsPrettierDirty = false;
          return result("", status);
        }
        if (args.includes("-G")) return result("", Number(state.markers === "removed"));
        return result("", 1);
      case "rebase":
        if (!args.includes("--continue")) {
          rebases += 1;
          if (state.conflicts) {
            pendingConflicts = state.conflicts;
            if (!state.notRebasing) fs.mkdirSync(path.join(root, "rebase-merge"));
            return result("CONFLICT (content): Merge conflict\n", 1, "error: could not apply commit\n");
          }
        }
        if (pendingConflicts.length) return result("", 1, "error: unresolved conflicts\n");
        head = rebases === 1 ? rebased : "1".repeat(40);
        return result(`Successfully rebased refs/heads/${branch}.\n`);
      case "restore":
        if (args.includes("--staged") && args.includes("--source=origin/main")) {
          mainCopied = args.slice(args.indexOf("--") + 1);
          pendingConflicts = pendingConflicts.filter((name) => !mainCopied.includes(name));
        }
        if (args.includes("--worktree") && args.includes(FIXTURE_DOCS[0])) changedFixtureDoc = false;
        return result();
      case "push": {
        const destination = `refs/heads/${branch}`;
        if (state.pushRejected || !args.includes(`--force-with-lease=${destination}:${remote}`)) {
          return result("", 1, "rejected (stale lease)");
        }
        remote = args.at(-1)?.split(":")[0] ?? "";
        pushes += 1;
        uploads.push(remote);
        return result();
      }
      default:
        throw new Error(`Unexpected git ${args.join(" ")}`);
    }
  }

  function gh(args: string[]) {
    switch (args[0] === "api" ? "api" : args[1]) {
      case "api": {
        if (state.releaseFailed) return result("", 1, "API offline");
        if (++releasePolls === 1 && state.releasePendingOnce) return result("in_progress\n");
        const pages = state.releasePages ?? [["completed"]];
        return result((args.includes("--paginate") ? pages : pages.slice(0, 1)).flat().join("\n"));
      }
      case "list":
        return json(state.draft ? [{ number: 7, isDraft: true, isCrossRepository: false }] : []);
      case "edit":
      case "ready":
        return result();
      case "create":
        return result("https://example.invalid/project/repo/pull/7\n");
      case "view": {
        const fields = args.at(-1) ?? "";
        if (fields === "number,isDraft") return json({ number: 7, isDraft: false });
        if (fields.includes("statusCheckRollup")) {
          const pending = ++ciPolls === 1 && state.checksPendingOnce;
          return json({
            state: "OPEN",
            baseRefName: "main",
            mergeable: state.ciConflictOnce && pushes === 1 ? "CONFLICTING" : "MERGEABLE",
            headRefOid: state.reportedHead ?? remote,
            statusCheckRollup: pending ? [{ status: "IN_PROGRESS", conclusion: "" }] : (state.checks ?? completed),
          });
        }
        return json({
          state: merged ? "MERGED" : "OPEN",
          headRefOid: remote,
          mergeable: "MERGEABLE",
          mergeCommit: { oid: main },
        });
      }
      case "merge": {
        if (state.movedAtMerge) remote = priorRemote;
        const expected = args[args.indexOf("--match-head-commit") + 1];
        if (args.includes("--match-head-commit") && remote !== expected) return result("", 1, "head changed");
        merged = state.mergeState !== "OPEN";
        return result();
      }
      default:
        throw new Error(`Unexpected gh ${args.join(" ")}`);
    }
  }

  async function run(command: string, args: string[], runOptions: { log?: string; env?: NodeJS.ProcessEnv }) {
    attempted.push([command, ...args].join(" "));
    if (args[0] === "node_modules/vitest/vitest.mjs" && args[2] === "tests/duplicates.test.ts") {
      isolatedNative.push(runOptions.env?.CODEGRAPH_NATIVE_REQUIRED);
    }
    if (command === "git") return git(args);
    if (command === "gh") return gh(args);
    if (args[0] === "scripts/check-changes.mjs") return result(state.fragment ?? fragment);
    if (args[1] === "build") {
      expect(inspectLock(options.lock)).toMatchObject({ holders: [{ pid: process.pid, mode: "shared" }] });
    }
    let docsStep: FakeState["docFailure"];
    if (args[0] === "node_modules/prettier/bin/prettier.cjs" && args.includes("--ignore-unknown"))
      docsStep = "prettier";
    if (args[0] === "--prefix" && args[1] === "site") docsStep = args[2] === "test" ? "site:test" : "site:build";
    if (args[1] === "docs:examples:check") docsStep = "docs:examples:check";
    if (args[0] === "node_modules/vitest/vitest.mjs" && /docs-examples|package-metadata/.test(args[2])) {
      docsStep = "docs-test";
    }
    if (docsStep) {
      // The documentation-only gate holds no lock; the full gate runs its example check inside its shared slot.
      if (!(docsStep === "docs:examples:check" && firstCodePath(afterRebase))) {
        expect(inspectLock(options.lock).state).toBe("free");
      }
      if (docsStep === "site:build") {
        if (state.dirty === "gate") dirty = true;
        if (state.changedDuringGate) head = original;
      }
      if (docsStep === state.docFailure) {
        if (!runOptions.log) throw new Error(`Expected log path for ${docsStep}`);
        fs.writeFileSync(runOptions.log, "broken documentation\n");
        return result("", 1);
      }
    }
    if (args[1] === "docs:examples" && state.docFailure === "docs:examples") {
      if (!runOptions.log) throw new Error("Expected log path for docs:examples");
      fs.writeFileSync(runOptions.log, "example producer failed\n");
      return result("", 1);
    }
    if (args[1] === "bench:fixtures") {
      const file = path.join(root, FIXTURE_DOCS[0]);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const matrix = {
        numTotalTests: 1,
        numFailedTests: Number(state.matrixFailed ?? false),
        unattributed: { failed: 0 },
      };
      fs.writeFileSync(file, JSON.stringify(matrix));
      const report = path.join(root, ".vitest", "fixture-matrix-report.json");
      fs.mkdirSync(path.dirname(report), { recursive: true });
      fs.writeFileSync(report, JSON.stringify({ success: !state.matrixSuiteFailed }));
    }
    if (args[1] === "check:static") {
      if (state.changedDuringStatic) head = original;
      if (state.staticFails) {
        if (!runOptions.log) throw new Error("Expected static check log path");
        fs.writeFileSync(runOptions.log, "error TS2307\n");
        return result("", 1);
      }
    }
    if (args[1] === "test:affected") {
      gated += 1;
      expect(args.slice(2)).toEqual(["--", "--skip-full"]);
      expect(inspectLock(options.lock)).toMatchObject({
        state: "held",
        holders: [{ pid: process.pid, mode: "shared" }],
      });
      if (state.dirty === "gate") dirty = true;
      if (state.changedDuringGate) head = original;
      if (state.gateLog) {
        if (!runOptions.log) throw new Error("Expected gate log path");
        fs.writeFileSync(runOptions.log, state.gateLog);
        return result("", 1);
      }
    }
    if (args[1] === "answers:snapshot:check" && state.changedFixtureDuringAnswers) changedFixtureDoc = true;
    if (args[2] === "tests/example.test.ts" && state.isolatedFails) {
      if (!runOptions.log) throw new Error("Expected isolated test log path");
      fs.writeFileSync(runOptions.log, "Error: missing local prerequisite\n");
      return result("", 1);
    }
    return result();
  }

  return {
    options,
    execute: () =>
      mergePr(options, {
        signal: new AbortController().signal,
        run,
        notify: (line: string) => notifications.push(line),
      }),
    count,
    attempted,
    uploads,
    notifications,
    isolatedNative,
    get merged() {
      return merged;
    },
    get gated() {
      return gated;
    },
    get amended() {
      return amended;
    },
    get mainCopied() {
      return mainCopied;
    },
  };
}

describe("maintainer merge guards", () => {
  it("uses explicit paths over environment settings and validates safety-sensitive inputs", () => {
    const root = tempDir();
    const paths = parseMergeArgs(
      [branch, title, "pr.md", "--lock", "chosen.lock"],
      {
        CODEGRAPH_MERGE_WORKTREE: "check out",
        CODEGRAPH_MERGE_LOCK: "env.lock",
        CODEGRAPH_MERGE_LOG_DIR: "logs",
      },
      root,
      root,
    );
    expect(paths).toMatchObject({
      worktree: path.join(root, "check out"),
      body: path.join(root, "pr.md"),
      lock: path.join(root, "chosen.lock"),
      logDir: path.join(root, "logs"),
      accepted: [],
    });
    expect(() => parseMergeArgs(["main", title, "pr.md"])).toThrow(/refusing/i);
    expect(() => parseMergeArgs([branch, title, "pr.md", "--poll-seconds", "0"])).toThrow(/poll-seconds/);
    expect(() => parseMergeArgs([branch, title, "pr.md", "--accept-env-failure", "only a message"])).toThrow(
      /file::test/,
    );
  });

  it("does not confuse a branch or commit label with a diagnostic at the start of a line", () => {
    const rebase = (stdout: string, stderr = "", status = 0) => classifyConflict({ status, stdout, stderr });
    expect(rebase(`Successfully rebased refs/heads/${branch}.\r\nApplying: CONFLICT in the title\n`)).toBe("ok");
    expect(rebase("progress\r\nCONFLICT (content): some file\n")).toBe("manual");
    expect(rebase("", "progress\nfatal: no upstream\n")).toBe("manual");
    expect(rebase("", "error: requires a clean worktree\n")).toBe("manual");
    expect(rebase("", "unexpected command failure", 1)).toBe("manual");
  });

  it("takes main's copy only when every conflicted file is an output the gate regenerates", () => {
    const conflict = { status: 1, stdout: "CONFLICT (content): Merge conflict\n", stderr: "" };
    const classify = (...files: string[]) => classifyConflict(conflict, files, true);
    expect(classify(...FIXTURE_DOCS)).toBe("generated");
    expect(classify("docs/coverage/call-forms.md")).toBe("generated");
    // Example blocks sit inside hand-written pages, so a conflict there needs a person.
    expect(classify("docs/benchmarks/accuracy.md")).toBe("manual");
    expect(classify("docs/benchmarks/paired.md", FIXTURE_DOCS[0])).toBe("manual");
    expect(classify("tests/snapshots/graph-edges/edge-corpus-go.txt", FIXTURE_DOCS[0])).toBe("generated");
    // Answer snapshots are only checked, and a source conflict always needs a person.
    expect(classify("tests/snapshots/answers/hono.txt")).toBe("manual");
    expect(classify("docs/coverage/call-forms.md", "src/indexer/scope.ts")).toBe("manual");
    expect(classify("tests/snapshots/graph-edges-old.txt")).toBe("manual");
    expect(classifyConflict(conflict, ["docs/coverage/call-forms.md"], false)).toBe("manual");
  });

  it("regenerates and commits after a generated-only conflict, then gates and merges the resulting SHA", async () => {
    const run = fixture({ conflicts: [FIXTURE_DOCS[1]], draft: true });
    await run.execute();
    expect(run.mainCopied).toEqual([FIXTURE_DOCS[1]]);
    expect(run.amended).toBe(true);
    expect(run.gated).toBe(1);
    expect(run.count("npm run build")).toBe(1);
    expect(run.count("npm run bench:fixtures")).toBe(1);
    expect(run.count("npm run bench:fixtures:check")).toBe(0);
    expect(run.count("npm run graph:snapshot")).toBe(1);
    expect(run.count("npm run graph:snapshot:check")).toBe(0);
    expect(run.count("npm run fixtures:check-clean")).toBe(1);
    expect(run.count("npm run answers:snapshot:check")).toBe(1);
    expect(run.uploads).toEqual([generated]);
    expect(run.merged).toBe(true);
    expect(run.count("gh pr ready 7")).toBe(1);
    expect(inspectLock(run.options.lock)).toEqual({ state: "free", holders: [] });
  });

  it.each([{ conflicts: [FIXTURE_DOCS[0], "src/parser.ts"] }, { conflicts: [FIXTURE_DOCS[0]], notRebasing: true }])(
    "stops rather than editing conflicts without an exclusively generated active rebase: %j",
    async (state) => {
      const run = fixture(state);
      await expect(run.execute()).rejects.toThrow(/manual rebase/i);
      expect(run.mainCopied).toEqual([]);
      expect(run.uploads).toEqual([]);
      expect(inspectLock(run.options.lock)).toEqual({ state: "free", holders: [] });
    },
  );

  it.each([{ matrixFailed: true }, { matrixSuiteFailed: true }])(
    "retries but never commits a fixture matrix with failed tests or suites: %j",
    async (state) => {
      const run = fixture(state);
      await expect(run.execute()).rejects.toThrow(/matrix has failing/i);
      expect(run.count("npm run bench:fixtures")).toBe(2);
      expect(run.amended).toBe(false);
      expect(run.uploads).toEqual([]);
    },
  );

  it("requires a change record even if the branch checker exits zero with a skip notice", async () => {
    const run = fixture({ fragment: "::notice::Skipping change records on a release commit.\n" });
    await expect(run.execute()).rejects.toThrow(/branch change record is required/i);
    expect(run.gated).toBe(0);
    expect(run.uploads).toEqual([]);
  });

  it("does not reach tests or publish after a failed static check", async () => {
    const run = fixture({ staticFails: true });
    await expect(run.execute()).rejects.toThrow(/check:static failed/);
    expect(run.gated).toBe(0);
    expect(run.uploads).toEqual([]);
  });

  it.each([
    { state: { committedTreeChanged: true }, error: /committed tree differs from the regenerated output/i },
    { state: { inputsChanged: true }, error: /build inputs changed during regeneration/i },
  ])("refuses to reuse regeneration when $error", async ({ state, error }) => {
    const run = fixture(state);
    await expect(run.execute()).rejects.toThrow(error);
    expect(run.gated).toBe(0);
    expect(run.uploads).toEqual([]);
  });

  it("rejects generated fixture drift instead of restoring it after checks", async () => {
    const run = fixture({ changedFixtureDuringAnswers: true });
    await expect(run.execute()).rejects.toThrow(/dirty/);
    expect(run.uploads).toEqual([]);
  });

  it("does not reuse a build or fixture results when a static check moves HEAD", async () => {
    const run = fixture({ changedDuringStatic: true });
    await expect(run.execute()).rejects.toThrow(/head changed during verification/);
    expect(run.count("npm run build")).toBe(2);
    for (const step of FIXTURE_CHECKS) expect(run.count(`npm run ${step}`)).toBe(1);
    expect(run.uploads).toEqual([]);
  });

  describe("documentation examples in the full gate", () => {
    const exact = (run: { attempted: string[] }, command: string) => run.attempted.filter((c) => c === command).length;
    const callForms = "node node_modules/vitest/vitest.mjs run tests/call-form-matrix.report.test.ts --maxWorkers=1";

    it("regenerates the examples after the build and the other generators and commits them in the same amend", async () => {
      const run = fixture({ exampleScript: true });
      await run.execute();
      const steps = [
        "npm run build",
        "npm run bench:fixtures",
        callForms,
        "npm run graph:snapshot",
        "npm run docs:examples",
      ];
      const positions = steps.map((step) => run.attempted.indexOf(step));
      expect(positions.every((position) => position >= 0)).toBe(true);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
      const written = positions.at(-1) ?? -1;
      const staged = run.attempted.indexOf("git add -u", written);
      const amend = run.attempted.indexOf("git commit --quiet --amend --no-edit");
      expect(staged).toBeGreaterThan(written);
      expect(amend).toBeGreaterThan(staged);
      expect(run.uploads).toEqual([generated]);
      expect(run.merged).toBe(true);
    });

    it("reuses the regenerated head: one build, one regeneration and no second example check", async () => {
      const run = fixture({ exampleScript: true });
      await run.execute();
      expect(exact(run, "npm run build")).toBe(1);
      expect(exact(run, "npm run docs:examples")).toBe(1);
      expect(exact(run, "npm run docs:examples:check")).toBe(0);
      expect(exact(run, "npm run graph:snapshot")).toBe(1);
      expect(run.gated).toBe(1);
    });

    it("checks, without writing again, when a static check moves HEAD and the reuse is lost", async () => {
      const run = fixture({ exampleScript: true, changedDuringStatic: true });
      await expect(run.execute()).rejects.toThrow(/head changed during verification/);
      expect(exact(run, "npm run docs:examples")).toBe(1);
      expect(exact(run, "npm run docs:examples:check")).toBe(1);
      expect(run.uploads).toEqual([]);
    });

    it("skips the step for a package without the script", async () => {
      const run = fixture();
      await run.execute();
      expect(exact(run, "npm run docs:examples")).toBe(0);
      expect(exact(run, "npm run docs:examples:check")).toBe(0);
      expect(run.merged).toBe(true);
    });

    it("stops before the gate and any push when the step fails", async () => {
      const run = fixture({ exampleScript: true, docFailure: "docs:examples" });
      await expect(run.execute()).rejects.toThrow(/docs:examples failed/);
      expect(run.amended).toBe(false);
      expect(run.gated).toBe(0);
      expect(run.uploads).toEqual([]);
      expect(run.merged).toBe(false);
      expect(inspectLock(run.options.lock)).toEqual({ state: "free", holders: [] });
    });
  });

  it("accepts only explicitly named failures and never hides a second failure in the same file", async () => {
    const gateLog = gatePrefix + gateFailure + gateSummary;
    const state = { gateLog, isolatedFails: true };
    const rule = "tests/example.test.ts::owner > explicit restart::missing local prerequisite";
    const unlisted = fixture(state);
    await expect(unlisted.execute()).rejects.toThrow(/isolated-test failed/);
    expect(unlisted.uploads).toEqual([]);
    const accepted = fixture(state, "--accept-env-failure", rule);
    await accepted.execute();
    expect(accepted.merged).toBe(true);
    expect(accepted.count("npm run answers:snapshot:check")).toBe(1);
    const wrongError = fixture(state, "--accept-env-failure", rule.replace("missing", "different"));
    await expect(wrongError.execute()).rejects.toThrow(/isolated-test failed/);
    const extraFailure = "FAIL  tests/example.test.ts > owner > different restart\nError: missing local prerequisite\n";
    const unlistedTest = fixture(
      { ...state, gateLog: gatePrefix + gateFailure + extraFailure + gateSummary },
      "--accept-env-failure",
      rule,
    );
    await expect(unlistedTest.execute()).rejects.toThrow(/isolated-test failed/);
    expect(unlistedTest.uploads).toEqual([]);
  });

  it("finishes a subtest that passes in isolation but stops on unrelated Vitest runtime errors", async () => {
    const gateLog = gatePrefix + gateFailure + gateSummary;
    const transient = fixture({ gateLog });
    await transient.execute();
    expect(transient.count("node node_modules/vitest/vitest.mjs run tests/example.test.ts")).toBe(1);
    expect(transient.merged).toBe(true);
    const gateError = "--- Unhandled Errors ---\nError: production build unavailable\n";
    const unhandled = fixture({ gateLog: gatePrefix + gateFailure + gateError + gateSummary });
    await expect(unhandled.execute()).rejects.toThrow(/test:affected failed/);
    expect(unhandled.uploads).toEqual([]);
  });

  it("preserves native-required mode when retrying a selected native suite", async () => {
    const gateLog = gatePrefix + gateFailure.replace("tests/example.test.ts", "tests/duplicates.test.ts") + gateSummary;
    const run = fixture({ gateLog });
    await run.execute();
    expect(run.isolatedNative).toEqual(["1"]);
    expect(run.merged).toBe(true);
  });

  it.each(["initial", "gate"] as const)("stops without pushing when the %s worktree is dirty", async (dirty) => {
    const run = fixture({ dirty });
    await expect(run.execute()).rejects.toThrow(/dirty/);
    expect(run.uploads).toEqual([]);
  });

  it("never pushes a head changed during the gate", async () => {
    const run = fixture({ changedDuringGate: true });
    await expect(run.execute()).rejects.toThrow(/head changed during verification/);
    expect(run.uploads).toEqual([]);
  });

  it("does not send a PR to GitHub if the leased push fails", async () => {
    const run = fixture({ pushRejected: true });
    await expect(run.execute()).rejects.toThrow(/stale lease/);
    expect(run.count("gh ")).toBe(0);
    expect(run.merged).toBe(false);
  });

  it.each([
    { checks: [], reason: /no checks/ },
    { checks: [{ status: "IN_PROGRESS", conclusion: "" }], reason: /running checks/ },
    { checks: [{ status: "IN_PROGRESS", conclusion: "SUCCESS" }], reason: /running checks/ },
    { checks: [{ status: "COMPLETED", conclusion: "FAILURE" }], reason: /failed CI/ },
    { checks: [{ status: "COMPLETED", conclusion: "NEUTRAL" }], reason: /failed CI/ },
    { checks: completed, reportedHead: original, reason: /different head/ },
  ])("refuses non-green or non-exact CI: $reason with $checks", async ({ reason, ...state }) => {
    const run = fixture(state);
    await expect(run.execute()).rejects.toThrow(reason);
    expect(run.merged).toBe(false);
  });

  it("waits for running checks and an active release, then rechecks the exact head", async () => {
    const run = fixture(
      { checksPendingOnce: true, releasePendingOnce: true },
      "--ci-wait-seconds",
      "5",
      "--release-wait-seconds",
      "5",
    );
    run.options.poll = 1;
    await run.execute();
    expect(run.notifications.join("\n")).toContain("running checks");
    expect(run.notifications.join("\n")).toContain("waiting for the running release workflow");
    expect(run.count("gh pr view 7 --json headRefOid,mergeable,statusCheckRollup")).toBe(3);
    expect(run.merged).toBe(true);
  });

  it("does not merge during a release on a later results page or after a release query fails", async () => {
    const busy = fixture({ releasePages: [["completed"], ["waiting"]] });
    await expect(busy.execute()).rejects.toThrow(/running release workflow.*timed out/);
    expect(busy.merged).toBe(false);
    const offline = fixture({ releaseFailed: true });
    await expect(offline.execute()).rejects.toThrow(/API offline/);
    expect(offline.merged).toBe(false);
  });

  it("gates a new SHA after a late rebase rather than reusing the previous check", async () => {
    const run = fixture({ ciConflictOnce: true });
    await run.execute();
    expect(run.gated).toBe(2);
    expect(run.uploads).toEqual([generated, "f".repeat(40)]);
    expect(run.merged).toBe(true);
  });

  it("pins the merge request so a head update after CI cannot merge", async () => {
    const run = fixture({ movedAtMerge: true });
    await expect(run.execute()).rejects.toThrow(/head changed/);
    expect(run.merged).toBe(false);
  });

  it("does not report a successful merge command as MERGED without confirmation", async () => {
    const run = fixture({ mergeState: "OPEN" });
    await expect(run.execute()).rejects.toThrow(/not verified MERGED/);
    expect(run.notifications.some((message) => message.includes("MERGED:"))).toBe(false);
  });

  it("--finish rechecks fixtures on the existing SHA and refuses a moved base", async () => {
    const run = fixture({}, "--finish");
    await run.execute();
    expect(run.uploads).toEqual([original]);
    expect(run.gated).toBe(0);
    for (const step of FIXTURE_CHECKS) expect(run.count(`npm run ${step}`)).toBe(1);
    expect(run.merged).toBe(true);
    const moved = fixture({ finishBaseMoved: true }, "--finish");
    await expect(moved.execute()).rejects.toThrow(/current origin\/main/);
    expect(moved.uploads).toEqual([]);
  });

  it("--finish checks the examples on the existing SHA, never writes them, and stops on drift", async () => {
    const run = fixture({ exampleScript: true }, "--finish");
    await run.execute();
    expect(run.attempted.filter((entry) => entry === "npm run docs:examples:check")).toHaveLength(1);
    expect(run.attempted).not.toContain("npm run docs:examples");
    expect(run.count("npm run build")).toBe(0);
    expect(run.count("git commit")).toBe(0);
    expect(run.uploads).toEqual([original]);
    const stale = fixture({ exampleScript: true, docFailure: "docs:examples:check" }, "--finish");
    await expect(stale.execute()).rejects.toThrow(/docs:examples:check failed/);
    expect(stale.uploads).toEqual([]);
    expect(stale.merged).toBe(false);
  });

  it("--dry-run does not fetch, rewrite, push, call GitHub, or acquire the lock", async () => {
    const run = fixture({}, "--dry-run");
    await run.execute();
    expect(run.notifications.join("\n")).toContain("--match-head-commit");
    expect(run.gated).toBe(0);
    expect(run.count("git fetch")).toBe(0);
    expect(run.count("git reset")).toBe(0);
    expect(run.count("gh ")).toBe(0);
    expect(run.uploads).toEqual([]);
    expect(fs.existsSync(run.options.logDir)).toBe(false);
  });

  describe("docs-only gate", () => {
    const fragmentPath = "changes/unreleased/example.md";
    const prose = ["docs/guide with spaces.md", "site/src/page.astro", "assets/new.svg", fragmentPath];
    const format = "node node_modules/prettier/bin/prettier.cjs";

    it("rebases, formats only changed (nondeleted) files, runs site checks, and pushes the formatted SHA with no lock", async () => {
      const deleted = "docs/deleted.md";
      const run = fixture({ paths: [...prose, deleted], deleted: [deleted], docsFormatChanges: true });
      await run.execute();
      expect(run.count("git rebase --no-autostash origin/main")).toBe(1);
      expect(run.count("node scripts/check-changes.mjs")).toBe(1);
      expect(run.attempted.filter((command) => command.startsWith(format))).toEqual([
        `${format} --write --ignore-unknown -- ${prose.join(" ")}`,
      ]);
      expect(run.attempted.filter((command) => command.startsWith("git add"))).toEqual([
        `git add -u -- ${prose.map((file) => `:(literal)${file}`).join(" ")}`,
      ]);
      expect(run.count("npm --prefix site test")).toBe(1);
      expect(run.count("npm --prefix site run build")).toBe(1);
      expect(run.count("npm run build")).toBe(0);
      expect(run.count("npm run bench:fixtures")).toBe(0);
      expect(run.count("npm run check:static")).toBe(0);
      expect(run.count("npm run test:affected")).toBe(0);
      expect(run.count("npm run docs:examples:check")).toBe(0);
      expect(run.count("node node_modules/vitest/vitest.mjs")).toBe(0);
      expect(fs.existsSync(databaseFile(run.options.lock))).toBe(false);
      expect(run.uploads).toEqual([generated]);
      expect(run.count(`gh pr merge 7 --squash --match-head-commit ${generated}`)).toBe(1);
      expect(run.merged).toBe(true);
    });

    it("checks the base and does not rewrite the verified SHA when resuming", async () => {
      const run = fixture({ paths: prose }, "--finish");
      await run.execute();
      expect(run.count(`${format} --check --ignore-unknown`)).toBe(1);
      expect(run.count("git rebase")).toBe(0);
      expect(run.count("git commit")).toBe(0);
      expect(run.uploads).toEqual([original]);
    });

    it.each([
      { state: { fragment: "::notice::No branch change record\n" }, reason: /change record is required/ },
      { state: { dirty: "initial" }, reason: /dirty/ },
      { state: { dirty: "gate" }, reason: /dirty/ },
      { state: { changedDuringGate: true }, reason: /head changed during verification/ },
      { state: { docFailure: "prettier" }, reason: /format failed/ },
      { state: { docFailure: "site:test" }, reason: /site:test failed/ },
      { state: { docFailure: "site:build" }, reason: /site:build failed/ },
    ] as const)("never publishes when a local docs check fails: $reason", async ({ state, reason }) => {
      const run = fixture({ paths: prose, ...state });
      await expect(run.execute()).rejects.toThrow(reason);
      expect(run.uploads).toEqual([]);
      expect(run.merged).toBe(false);
    });

    it.each([
      { state: { checks: [] }, reason: /no checks/ },
      { state: { checks: [{ status: "COMPLETED", conclusion: "FAILURE" }] }, reason: /failed CI/ },
      { state: { reportedHead: original }, reason: /different head/ },
      { state: { releasePages: [["completed"], ["in_progress"]] }, reason: /waiting for the running release/ },
      { state: { movedAtMerge: true }, reason: /head changed/ },
    ])("retains remote safety checks for prose: $reason", async ({ state, reason }) => {
      const run = fixture({ paths: prose, ...state });
      await expect(run.execute()).rejects.toThrow(reason);
      expect(run.merged).toBe(false);
    });

    it.each(["fresh", "stale", "missing-declarations", undefined] as const)(
      "runs the documented example and package checks, building only if the artifacts are not fresh (%s)",
      async (docsDist) => {
        const state = docsDist ? { docsDist } : {};
        const run = fixture({ paths: ["README.md", fragmentPath], ...state });
        await run.execute();
        expect(run.count("node node_modules/vitest/vitest.mjs run tests/docs-examples.test.ts --maxWorkers=1")).toBe(1);
        expect(run.count("node node_modules/vitest/vitest.mjs run tests/package-metadata.test.ts --maxWorkers=1")).toBe(
          1,
        );
        expect(run.count("npm run build")).toBe(docsDist === "fresh" ? 0 : 1);
        expect(run.count("npm run check:static")).toBe(0);
        expect(run.merged).toBe(true);
      },
    );

    it("only runs the package documentation test for a package-doc-only input and does not ignore its failure", async () => {
      const run = fixture({ paths: ["docs/cli.md", fragmentPath], docFailure: "docs-test", docsDist: "fresh" });
      await expect(run.execute()).rejects.toThrow(/docs-test failed/);
      expect(run.count("node node_modules/vitest/vitest.mjs run tests/docs-examples.test.ts")).toBe(0);
      expect(run.count("node node_modules/vitest/vitest.mjs run tests/package-metadata.test.ts")).toBe(1);
      expect(run.uploads).toEqual([]);
    });

    it.each([
      { exampleScript: true, markers: "present", expected: 1 },
      { exampleScript: true, markers: "removed", expected: 1 },
      { exampleScript: true, expected: 0 },
      { exampleScript: false, markers: "present", expected: 0 },
    ] as const)(
      "runs the optional generated-example gate only for marked pages: %j",
      async ({ expected, ...state }) => {
        const run = fixture({ ...state, paths: ["docs/review-workflows.md", fragmentPath], docsDist: "fresh" });
        await run.execute();
        expect(run.count("npm run docs:examples:check")).toBe(expected);
        expect(run.count("npm run build")).toBe(0);
      },
    );

    it("builds for marked examples when needed and stops if the generator reports drift", async () => {
      const run = fixture({
        paths: ["docs/review-workflows.md", fragmentPath],
        exampleScript: true,
        markers: "present",
        docFailure: "docs:examples:check",
      });
      await expect(run.execute()).rejects.toThrow(/docs:examples:check failed/);
      expect(run.count("npm run build")).toBe(1);
      expect(run.uploads).toEqual([]);
    });

    it("checks marked examples without regenerating them", async () => {
      const run = fixture({
        paths: ["docs/review-workflows.md", fragmentPath],
        exampleScript: true,
        markers: "present",
        docsDist: "fresh",
      });
      await run.execute();
      expect(run.attempted.filter((entry) => entry === "npm run docs:examples:check")).toHaveLength(1);
      expect(run.attempted).not.toContain("npm run docs:examples");
      expect(run.merged).toBe(true);
    });

    it("reports a docs-only plan before fetch, but runs the full gate if the rebased diff requires it", async () => {
      const state = { paths: prose, pathsAfterRebase: [FIXTURE_DOCS[1], ...prose] };
      const preview = fixture(state, "--dry-run");
      await preview.execute();
      expect(preview.notifications.join("\n")).toContain("Docs-only fast path");
      expect(preview.count("git diff --name-only --no-renames -z origin/main...HEAD")).toBe(1);
      expect(fs.existsSync(databaseFile(preview.options.lock))).toBe(false);
      const run = fixture(state);
      await run.execute();
      expect(run.notifications.join("\n")).toContain(`Full gate: "${FIXTURE_DOCS[1]}"`);
      expect(run.count("npm run bench:fixtures")).toBe(1);
      expect(run.gated).toBe(1);
      expect(run.count("npm --prefix site")).toBe(0);
    });

    it.each([
      "docs/coverage/call-forms.md",
      "docs/benchmarks/fixture-snapshot.example.json",
      "docs/benchmarks/README.md",
      "docs/benchmarks/scenarios.json",
      "tests/samples/fixture.md",
      "src/module.md",
      "packages/codegraph-core/README.md",
      "scripts/notes.md",
      ".odw/workflows/notes.md",
      "codegraph-skill/codegraph/SKILL.md",
      "unknown.txt",
    ])("names the code path in a mixed dry run: %s", async (file) => {
      const run = fixture({ paths: ["CONTRIBUTING.md", file, fragmentPath] }, "--dry-run");
      await run.execute();
      expect(run.notifications.join("\n")).toContain(`Full gate: "${file}"`);
      expect(run.count("git fetch")).toBe(0);
      expect(run.count("gh ")).toBe(0);
    });
  });
});

const databaseFile = (lock: string) => `${lock}.v2.sqlite`;

type LockJob = {
  pid: number;
  host: string;
  command: string;
  startTime: string;
  mode: string;
  slots: number;
  child?: { pid?: number; startTime?: string } | null | undefined;
};
type LockHolder = LockJob & { id: string; state: string };
const holdersOf = (lock: string): LockHolder[] => inspectLock(lock, () => true).holders;

function addJob(lock: string, state: "waiting" | "running", job: LockJob) {
  const db = openLockDatabase(lock);
  try {
    const result = db
      .prepare(
        `INSERT INTO jobs (pid, host, command, start_time, mode, slots, state, child_pid, child_start_time)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        job.pid,
        job.host,
        job.command,
        job.startTime,
        job.mode,
        job.slots,
        state,
        job.child === null ? 0 : (job.child?.pid ?? null),
        job.child?.startTime ?? null,
      );
    return String(result.lastInsertRowid);
  } finally {
    db.close();
  }
}

describe("heavy lock", () => {
  it("publishes a readable holder, excludes a second job and clears the record on interruption", async () => {
    const options = { ...optionsFor(tempDir()), slots: 1 };
    const controller = new AbortController();
    const notify = () => {};
    await expect(
      withHeavyLock(
        options,
        async () => {
          const active = inspectLock(options.lock);
          expect(active.state).toBe("held");
          const [observed] = active.holders;
          expect(observed).toMatchObject({
            pid: process.pid,
            host: os.hostname(),
            command: expect.stringContaining("vitest"),
            mode: "shared",
          });
          expect(Date.parse(String(observed.startTime))).toBeGreaterThan(0);
          await expect(
            withHeavyLock(
              options,
              () => {
                throw new Error("Competing task entered the heavy section");
              },
              controller.signal,
              notify,
            ),
          ).rejects.toThrow(/timed out/i);
          controller.abort(new Error("Interrupted"));
          controller.signal.throwIfAborted();
        },
        controller.signal,
        notify,
      ),
    ).rejects.toThrow("Interrupted");
    expect(inspectLock(options.lock)).toEqual({ state: "free", holders: [] });
  });

  it("reports a dead holder without stealing or deleting its lock", async () => {
    const options = optionsFor(tempDir());
    const holder = {
      mode: "shared",
      slots: 3,
      pid: 2 ** 31 - 1,
      host: os.hostname(),
      command: "npm run check:pr",
      startTime: new Date().toISOString(),
    };
    const id = addJob(options.lock, "running", holder);
    const record = holdersOf(options.lock);
    expect(inspectLock(options.lock)).toEqual({
      state: "stale",
      holders: [{ ...holder, id, state: "stale" }],
    });
    await expect(
      withHeavyLock(
        options,
        () => {
          throw new Error("Should not enter the heavy section");
        },
        new AbortController().signal,
        () => {},
      ),
    ).rejects.toThrow(/stale lock holder/i);
    expect(holdersOf(options.lock)).toEqual(record);
  });

  it("refuses an unreadable database without replacing it or starting the job", async () => {
    const options = optionsFor(tempDir());
    const file = databaseFile(options.lock);
    const original = "not a SQLite database\n";
    fs.writeFileSync(file, original);
    expect(() => inspectLock(options.lock)).toThrow(/file is not a database/i);
    await expect(
      withHeavyLock(
        options,
        () => "ran",
        new AbortController().signal,
        () => {},
      ),
    ).rejects.toThrow(/file is not a database/i);
    expect(fs.readFileSync(file, "utf8")).toBe(original);
  });

  it("records separate children without modifying or releasing another shared holder", async () => {
    const options = optionsFor(tempDir());
    const signal = new AbortController().signal;
    const notify = () => {};
    const window = Promise.withResolvers<void>();
    const first = withHeavyLock(options, () => window.promise, signal, notify);
    const firstId = inspectLock(options.lock).holders[0].id;
    try {
      await withHeavyLock(
        options,
        ({ recordChild }: { recordChild: (child?: { pid: number; startTime: Date }) => void }) => {
          const since = new Date();
          recordChild({ pid: process.pid + 1, startTime: since });
          expect(inspectLock(options.lock).holders).toMatchObject([
            { id: firstId, child: null },
            { child: { pid: process.pid + 1, startTime: since.toISOString() } },
          ]);
        },
        signal,
        notify,
      );
      expect(inspectLock(options.lock).holders).toMatchObject([{ id: firstId, child: null }]);
    } finally {
      window.resolve();
      await first;
    }
  });
});

describe("stale holder takeover", () => {
  const RUNNER = 2 ** 31 - 1;
  const CHILD = 2 ** 31 - 2;
  const spawned = Date.parse("2026-12-19T10:00:00.000Z");

  function writeHolder(lock: string, overrides: Partial<LockJob> = {}) {
    const owner = {
      mode: "exclusive",
      slots: 3,
      pid: RUNNER,
      host: os.hostname(),
      command: '"node" "heavy-lock.mjs" "--" "npm" "run" "build"',
      startTime: new Date(spawned - 1000).toISOString(),
      child: { pid: CHILD, startTime: new Date(spawned).toISOString() },
      ...overrides,
    };
    const id = addJob(lock, "running", owner);
    return { holder: { ...owner, id }, record: holdersOf(lock) };
  }

  interface Probes {
    alive: (pid: number) => boolean;
    startTime: (pid: number) => number;
  }

  // Fake process table: PIDs in `running` are alive, and report the start time given for them.
  function table(running: Record<number, number>): Probes {
    return {
      alive: (pid: number) => pid in running,
      startTime: (pid: number) => {
        if (!(pid in running)) throw new Error(`PID ${pid} is not running`);
        return running[pid];
      },
    };
  }

  async function acquire(lock: string, probes: Probes) {
    const options = { ...optionsFor(path.dirname(lock)), lock };
    const notes: string[] = [];
    let entered = false;
    const run = withHeavyLock(
      options,
      () => {
        entered = true;
        expect(inspectLock(lock, (pid) => pid === process.pid || probes.alive(pid))).toMatchObject({
          state: "held",
          holders: [{ pid: process.pid }],
        });
        return "ran";
      },
      new AbortController().signal,
      (line: string) => notes.push(line),
      probes,
    );
    return { run, notes, entered: () => entered };
  }

  function untouched(lock: string, record: LockHolder[]) {
    expect(holdersOf(lock)).toEqual(record);
  }

  it("takes over when the runner and its child are both dead, and says whose lock it took", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const { holder } = writeHolder(lock);
    const { run, notes, entered } = await acquire(lock, table({ [process.pid]: 0 }));
    await expect(run).resolves.toBe("ran");
    expect(entered()).toBe(true);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("Took over heavy lock");
    expect(notes[0]).toContain(`"pid":${holder.pid}`);
    expect(inspectLock(lock)).toEqual({ state: "free", holders: [] });
  });

  it("refuses while the child of a dead runner is still running", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const { record } = writeHolder(lock);
    const { run, entered } = await acquire(lock, table({ [CHILD]: spawned + 40 }));
    await expect(run).rejects.toThrow(new RegExp(`stale lock holder.*child PID ${CHILD} is still running`, "is"));
    expect(entered()).toBe(false);
    untouched(lock, record);
  });

  it("takes over when the child PID is alive but was started at another time (PID reuse)", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    writeHolder(lock);
    const { run } = await acquire(lock, table({ [CHILD]: spawned + 60_000 }));
    await expect(run).resolves.toBe("ran");
    const earlier = path.join(tempDir(), "heavy.lock");
    writeHolder(earlier);
    await expect((await acquire(earlier, table({ [CHILD]: spawned - 60_000 }))).run).resolves.toBe("ran");
  });

  it("treats a child started within the clock tolerance of the record as the same process", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const { record } = writeHolder(lock);
    const { run } = await acquire(lock, table({ [CHILD]: spawned - 1500 }));
    await expect(run).rejects.toThrow(/still running/);
    untouched(lock, record);
  });

  it("refuses a holder on another host even when every process is gone", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const { record } = writeHolder(lock, { host: `other-${os.hostname()}` });
    const { run, entered } = await acquire(lock, table({ [process.pid]: 0 }));
    await expect(run).rejects.toThrow(/timed out/i);
    expect(entered()).toBe(false);
    untouched(lock, record);
  });

  it("keeps waiting while the runner is alive even when its child is gone", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const { record } = writeHolder(lock);
    const { run, entered } = await acquire(lock, table({ [RUNNER]: 0 }));
    await expect(run).rejects.toThrow(/timed out/i);
    expect(entered()).toBe(false);
    untouched(lock, record);
  });

  it("refuses a stale record interrupted during child launch", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const { record } = writeHolder(lock, { child: undefined });
    const { run, entered } = await acquire(lock, table({ [process.pid]: 0 }));
    await expect(run).rejects.toThrow(/stale lock holder.*child launch was not recorded/is);
    expect(entered()).toBe(false);
    untouched(lock, record);
  });

  it.each([
    ["a child without a PID", { startTime: new Date(spawned).toISOString() }],
    ["a child without a start time", { pid: CHILD }],
  ])("refuses %s", async (_label, child) => {
    const lock = path.join(tempDir(), "heavy.lock");
    const { record } = writeHolder(lock, { child });
    const { run } = await acquire(lock, table({ [process.pid]: 0 }));
    await expect(run).rejects.toThrow(/child record is invalid/);
    untouched(lock, record);
  });

  it("refuses when a live child's start time cannot be read", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const { record } = writeHolder(lock);
    const probes = {
      alive: (pid: number) => pid === CHILD,
      startTime: () => {
        throw new Error("access denied");
      },
    };
    const { run } = await acquire(lock, probes);
    await expect(run).rejects.toThrow(/could not be checked \(access denied\)/);
    untouched(lock, record);
  });

  it("refuses when the liveness check itself fails", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const { record } = writeHolder(lock);
    const probes = {
      alive: (pid: number) => {
        if (pid === CHILD) throw new Error("EACCES");
        return false;
      },
      startTime: () => spawned,
    };
    const { run } = await acquire(lock, probes);
    await expect(run).rejects.toThrow(/could not be checked \(EACCES\)/);
    untouched(lock, record);
  });

  it("rechecks a holder changed while its child's start time was being looked up", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const { holder } = writeHolder(lock);
    const newer = new Date(spawned + 60_000).toISOString();
    const { run, entered } = await acquire(lock, {
      alive: (pid: number) => pid === CHILD,
      startTime: () => {
        // A separate connection can write while the probe is running.
        const db = openLockDatabase(lock);
        try {
          db.prepare("UPDATE jobs SET child_start_time = ? WHERE id = ?").run(newer, Number(holder.id));
        } finally {
          db.close();
        }
        return Date.parse(newer);
      },
    });
    await expect(run).rejects.toThrow(/timed out/i);
    expect(entered()).toBe(false);
    expect(holdersOf(lock)).toMatchObject([{ id: holder.id, child: { pid: CHILD, startTime: newer } }]);
  });

  it("recovers a stale shared holder without releasing or counting a live peer", async () => {
    const options = { ...optionsFor(tempDir()), slots: 2 };
    const { lock } = options;
    const signal = new AbortController().signal;
    const notes: string[] = [];
    const notify = (text: string) => notes.push(text);
    const probes = table({ [process.pid]: 0, [CHILD]: spawned + 60_000 });
    await withHeavyLock(
      options,
      async () => {
        const [live] = holdersOf(lock);
        addJob(lock, "running", {
          ...live,
          pid: RUNNER,
          mode: "shared",
          child: { pid: CHILD, startTime: new Date(spawned).toISOString() },
        });
        const reports: string[] = [];
        expect(reportLock(lock, (text: string) => reports.push(text))).toBe(1);
        expect(JSON.parse(reports[0]).holders).toMatchObject([
          { pid: process.pid, mode: "shared", state: "held" },
          { pid: RUNNER, mode: "shared", state: "stale" },
        ]);
        await withHeavyLock(
          options,
          () => {
            expect(inspectLock(lock).holders).toMatchObject([{ id: live.id, pid: process.pid }, { pid: process.pid }]);
          },
          signal,
          notify,
          probes,
        );
        expect(inspectLock(lock).holders).toMatchObject([{ id: live.id }]);
      },
      signal,
      notify,
      probes,
    );
    expect(notes).toEqual([expect.stringContaining(`"pid":${RUNNER}`)]);
  });

  it("--clear-stale keeps the other shared holders and refuses an unrecorded launch", async () => {
    const options = optionsFor(tempDir());
    const { lock } = options;
    const signal = new AbortController().signal;
    const probes = table({ [process.pid]: 0, [CHILD]: spawned });
    await withHeavyLock(
      options,
      async () => {
        const [live] = holdersOf(lock);
        const done = addJob(lock, "running", { ...live, pid: RUNNER, child: null });
        const child = addJob(lock, "running", {
          ...live,
          pid: RUNNER - 2,
          child: { pid: CHILD, startTime: new Date(spawned).toISOString() },
        });
        const launching = addJob(lock, "running", { ...live, pid: RUNNER - 3, child: undefined });
        const result = clearStaleLock(lock, probes);
        expect(result.cleared).toBe(true);
        expect(result.reason).toMatch(new RegExp(`Cleared stale heavy lock.*"id":"${done}"`));
        expect(result.reason).toMatch(new RegExp(`child PID ${CHILD} is still running`));
        expect(result.reason).toMatch(/child launch was not recorded/);
        expect(inspectLock(lock).holders.map((holder: { id: string }) => holder.id)).toEqual([
          live.id,
          child,
          launching,
        ]);
        await expect(
          withHeavyLock(
            options,
            () => "ran",
            signal,
            () => {},
            probes,
          ),
        ).rejects.toThrow(/still running/);
        const cleared = clearStaleLock(lock, table({ [process.pid]: 0 }));
        expect(cleared.cleared).toBe(true);
        await expect(
          withHeavyLock(
            options,
            () => "ran",
            signal,
            () => {},
            probes,
          ),
        ).rejects.toThrow(/child launch was not recorded/);
      },
      signal,
      () => {},
      probes,
    );
    expect(inspectLock(lock).holders).toMatchObject([{ pid: RUNNER - 3 }]);
  });

  it("takes over from a holder whose PID went to another process after a restart", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    writeHolder(lock);
    const restarted = table({ [process.pid]: 0, [RUNNER]: spawned + 60_000 });
    const { run, notes } = await acquire(lock, restarted);
    await expect(run).resolves.toBe("ran");
    expect(notes).toEqual([expect.stringContaining(`"pid":${RUNNER}`)]);
  });

  describe("--clear-stale", () => {
    it("clears a holder whose recorded child is gone", () => {
      const lock = path.join(tempDir(), "heavy.lock");
      writeHolder(lock);
      expect(clearStaleLock(lock, table({})).cleared).toBe(true);
      expect(inspectLock(lock)).toEqual({ state: "free", holders: [] });
    });

    it("clears a record whose child PID was reused by another process", () => {
      const lock = path.join(tempDir(), "heavy.lock");
      writeHolder(lock);
      expect(clearStaleLock(lock, table({ [CHILD]: spawned + 60_000 })).cleared).toBe(true);
    });

    it("clears a record whose runner PID and child PID belong to processes that started later", () => {
      const lock = path.join(tempDir(), "heavy.lock");
      writeHolder(lock);
      const restarted = table({ [RUNNER]: spawned + 60_000, [CHILD]: spawned + 60_000 });
      const reports: string[] = [];
      expect(reportLock(lock, (text: string) => reports.push(text), restarted)).toBe(1);
      expect(JSON.parse(reports[0])).toMatchObject({ state: "stale", holders: [{ pid: RUNNER, state: "stale" }] });
      expect(clearStaleLock(lock, restarted).cleared).toBe(true);
      expect(inspectLock(lock)).toEqual({ state: "free", holders: [] });
    });

    it("keeps a record whose runner PID was reused while its child still runs", () => {
      const lock = path.join(tempDir(), "heavy.lock");
      const { record } = writeHolder(lock);
      const result = clearStaleLock(lock, table({ [RUNNER]: spawned + 60_000, [CHILD]: spawned }));
      expect(result.cleared).toBe(false);
      expect(result.reason).toMatch(new RegExp(`child PID ${CHILD} is still running`));
      untouched(lock, record);
    });

    it("refuses a record whose child is still running", () => {
      const lock = path.join(tempDir(), "heavy.lock");
      const { record } = writeHolder(lock);
      const result = clearStaleLock(lock, table({ [CHILD]: spawned }));
      expect(result.cleared).toBe(false);
      expect(result.reason).toMatch(new RegExp(`child PID ${CHILD} is still running`));
      untouched(lock, record);
    });

    it("refuses a record on another host and a record whose runner is alive", () => {
      const lock = path.join(tempDir(), "heavy.lock");
      const { record } = writeHolder(lock, { host: `other-${os.hostname()}` });
      expect(clearStaleLock(lock, table({})).reason).toMatch(/held by host other-/);
      untouched(lock, record);
      const alive = path.join(tempDir(), "heavy.lock");
      writeHolder(alive);
      expect(clearStaleLock(alive, table({ [RUNNER]: 0 })).reason).toMatch(/held by a live process/);
    });
  });

  describe("with real processes", () => {
    it("records the child that the runner started, with its start time", async () => {
      const dir = tempDir();
      const lock = path.join(dir, "heavy.lock");
      const options = parseHeavyArgs(["--lock", lock, "--", "node", "-e", childProgram(dir, "a", 0)], {}, dir, dir);
      if (options.mode !== "run") throw new Error("Expected a run");
      const before = Date.now();
      const running = runHeavy(options, {
        signal: new AbortController().signal,
        notify: () => {},
        env: process.env,
      });
      await until(() => fs.existsSync(path.join(dir, "a.started")), "the command to start");
      const childPid = Number(fs.readFileSync(path.join(dir, "a.pid"), "utf8"));
      const {
        holders: [holder],
      } = inspectLock(lock);
      expect(holder).toMatchObject({ pid: process.pid, child: { pid: childPid } });
      const started = Date.parse(holder.child.startTime);
      expect(started).toBeGreaterThanOrEqual(before);
      expect(started).toBeLessThanOrEqual(Date.now());
      fs.writeFileSync(path.join(dir, "a.go"), "");
      await expect(running).resolves.toBe(0);
      expect(inspectLock(lock)).toEqual({ state: "free", holders: [] });
    }, 30_000);

    it("records a merge subprocess as the current holder's child", async () => {
      const dir = tempDir();
      const options = optionsFor(dir);
      const controller = new AbortController();
      const running = withHeavyLock(
        options,
        ({ recordChild }: { recordChild: (child?: { pid: number; startTime: Date }) => void }) =>
          runCommand("node", ["-e", childProgram(dir, "a", 0)], {
            cwd: dir,
            signal: controller.signal,
            env: process.env,
            log: undefined,
            onSpawning: () => recordChild(undefined),
            onSpawn: recordChild,
          }),
        controller.signal,
        () => {},
      );
      try {
        await until(() => fs.existsSync(path.join(dir, "a.started")), "the merge subprocess to start");
        const pid = Number(fs.readFileSync(path.join(dir, "a.pid"), "utf8"));
        expect(inspectLock(options.lock).holders).toMatchObject([{ child: { pid } }]);
      } finally {
        fs.writeFileSync(path.join(dir, "a.go"), "");
        await running;
      }
      expect(inspectLock(options.lock).state).toBe("free");
    }, 30_000);

    it("reads the real start time of a running process within the recorded tolerance", () => {
      const before = Date.now();
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
        stdio: "ignore",
        windowsHide: true,
      });
      try {
        const started = processStartTime(child.pid ?? 0);
        expect(Math.abs(started - before)).toBeLessThan(3000);
      } finally {
        child.kill();
      }
    }, 60_000);
  });
});

describe("heavy lock queue", () => {
  const GONE = 2 ** 31 - 1;
  const CHILD = 2 ** 31 - 2;
  const noop = () => {};
  const never = new AbortController().signal;
  // Only this process is alive, and it started long ago.
  const probes = { alive: (pid: number) => pid === process.pid, startTime: () => 0 };

  function queueOf(lock: string): number[] {
    const lines: string[] = [];
    reportLock(lock, (line: string) => lines.push(line));
    const { queue } = JSON.parse(lines[0]) as { queue: LockJob[] };
    return queue.map(({ pid }) => pid);
  }

  function writeTicket(lock: string, overrides: Partial<LockJob> = {}) {
    const ticket = {
      pid: GONE,
      host: os.hostname(),
      command: '"node" "heavy-lock.mjs" "--" "npm" "run" "build"',
      startTime: new Date().toISOString(),
      mode: "shared",
      slots: 3,
      ...overrides,
    };
    addJob(lock, "waiting", ticket);
    return ticket;
  }

  // Takes the lock and keeps it until `release()`.
  function holdLock(lock: string) {
    const { promise, resolve: release } = Promise.withResolvers<void>();
    const run = withHeavyLock({ lock, lockWait: 0, poll: 10, slots: 1 }, () => promise, never, noop, probes);
    expect(inspectLock(lock, probes.alive).state).toBe("held");
    return { release, run };
  }

  function waiter(lock: string, poll: number, lockWait: number, signal = never, notify: (line: string) => void = noop) {
    return withHeavyLock({ lock, lockWait, poll, slots: 1 }, () => "ran", signal, notify, probes);
  }

  it("hands the lock to waiters in arrival order, even when a later one polls more often", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const holder = holdLock(lock);
    const order: string[] = [];
    const arrive = (name: string, poll: number) =>
      withHeavyLock(
        { lock, lockWait: 20_000, poll, slots: 1 },
        () => {
          order.push(name);
        },
        never,
        noop,
        probes,
      );
    const waiting = [arrive("A", 60), arrive("B", 30), arrive("C", 2)];
    expect(queueOf(lock)).toHaveLength(3);
    holder.release();
    await holder.run;
    await Promise.all(waiting);
    expect(order).toEqual(["A", "B", "C"]);
    expect(queueOf(lock)).toEqual([]);
    expect(inspectLock(lock)).toEqual({ state: "free", holders: [] });
  });

  it.each([
    ["shared", "exclusive"],
    ["exclusive", "shared"],
  ] as const)("does not run a %s holder alongside a %s holder even when shared slots are free", async (first, next) => {
    const lock = path.join(tempDir(), "heavy.lock");
    const options = { lock, lockWait: 0, poll: 5 };
    await withHeavyLock(
      { ...options, lockMode: first },
      async () => {
        const other = withHeavyLock({ ...options, lockMode: next }, () => "overlapped", never, noop, probes);
        await expect(other).rejects.toThrow(/timed out/i);
        expect(inspectLock(lock).holders).toMatchObject([{ mode: first }]);
      },
      never,
      noop,
      probes,
    );
  });

  function jobsOf(lock: string, patience: number) {
    const order: string[] = [];
    const jobs: { release: () => void; run: Promise<void> }[] = [];
    const arrive = (name: string, lockMode: "shared" | "exclusive", slots: number, poll: number) => {
      const { promise, resolve: release } = Promise.withResolvers<void>();
      const run = withHeavyLock(
        { lock, lockWait: 3000, poll, lockMode, slots, patience },
        () => {
          order.push(name);
          return promise;
        },
        never,
        noop,
        probes,
      );
      const job = { release, run };
      jobs.push(job);
      return job;
    };
    const finish = async () => {
      for (const job of jobs) job.release();
      await Promise.all(jobs.map((job) => job.run));
    };
    return { order, arrive, finish };
  }

  it("lets shared jobs pass a patient exclusive waiter, then runs exclusive jobs one after the other", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const { order, arrive, finish } = jobsOf(lock, 60_000);
    try {
      const a = arrive("A", "shared", 3, 5);
      const first = arrive("first", "exclusive", 3, 40);
      const b = arrive("B", "shared", 3, 5);
      await until(() => order.includes("B"), "the shared job behind the exclusive waiter");
      const c = arrive("C", "shared", 2, 2);
      const second = arrive("second", "exclusive", 3, 40);
      a.release();
      await until(() => order.includes("C"), "the shared job in the free slot");
      b.release();
      const d = arrive("D", "shared", 1, 2);
      c.release();
      await until(() => order.includes("first"), "the first exclusive waiter");
      first.release();
      await until(() => order.includes("second"), "the second exclusive waiter");
      second.release();
      await until(() => order.includes("D"), "the shared waiter behind both");
      d.release();
      expect(order).toEqual(["A", "B", "C", "first", "second", "D"]);
    } finally {
      await finish();
    }
  });

  it("drains earlier holders before an exclusive waiter that has waited for long, then admits shared jobs", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const { order, arrive, finish } = jobsOf(lock, 0);
    try {
      const a = arrive("A", "shared", 3, 5);
      const b = arrive("B", "shared", 3, 5);
      const c = arrive("C", "shared", 3, 5);
      expect(order).toEqual(["A", "B", "C"]);
      const d = arrive("D", "shared", 4, 40);
      const timing = arrive("timing", "exclusive", 3, 20);
      arrive("E", "shared", 3, 2);
      const found: string[] = [];
      expect(reportLock(lock, (text: string) => found.push(text))).toBe(0);
      expect(JSON.parse(found[0])).toMatchObject({
        holders: [{ mode: "shared" }, { mode: "shared" }, { mode: "shared" }],
        queue: [{ mode: "shared" }, { mode: "exclusive" }, { mode: "shared" }],
      });
      a.release();
      await until(() => order.includes("D"), "the first shared waiter");
      expect(order).toEqual(["A", "B", "C", "D"]);
      b.release();
      c.release();
      await b.run;
      await c.run;
      // E asks every 2 ms and would fit beside D.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(inspectLock(lock).holders).toHaveLength(1);
      expect(order).toEqual(["A", "B", "C", "D"]);
      d.release();
      await until(() => order.includes("timing"), "the exclusive waiter");
      expect(inspectLock(lock).holders).toMatchObject([{ mode: "exclusive" }]);
      expect(order).toEqual(["A", "B", "C", "D", "timing"]);
      timing.release();
      await until(() => order.includes("E"), "the shared waiter after timing");
      expect(order).toEqual(["A", "B", "C", "D", "timing", "E"]);
    } finally {
      await finish();
    }
    expect(inspectLock(lock).state).toBe("free");
  });

  it("rolls back an interrupted SQLite writer and leaves the queue usable", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    openLockDatabase(lock).close();
    const program = `
      process.once("message", () => process.exit(0));
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(${JSON.stringify(databaseFile(lock))});
      db.exec("BEGIN IMMEDIATE");
      db.prepare("INSERT INTO jobs (mode, slots, state, pid, host, command, start_time) VALUES ('exclusive', 1, 'running', ?, ?, 'unfinished insert', ?)").run(
        ${process.pid}, ${JSON.stringify(os.hostname())}, new Date().toISOString()
      );
      process.send("transaction open");
    `;
    const writer = spawn(process.execPath, ["-e", program], {
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const ready = Promise.withResolvers<unknown>();
    const exit = Promise.withResolvers<number | null>();
    writer.once("message", ready.resolve);
    writer.once("close", (code) => {
      ready.reject(new Error(`SQLite writer exited before opening a transaction (${code}).`));
      exit.resolve(code);
    });
    try {
      expect(await ready.promise).toBe("transaction open");
      expect(inspectLock(lock).state).toBe("free");
      writer.send("exit without committing");
      expect(await exit.promise).toBe(0);
      await expect(waiter(lock, 10, 0)).resolves.toBe("ran");
      expect(inspectLock(lock).state).toBe("free");
    } finally {
      if (writer.exitCode === null && writer.signalCode === null) writer.kill();
      await exit.promise;
    }
  });

  it("waits behind a live waiter that arrived earlier although the lock is free", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    writeTicket(lock, { pid: process.pid });
    const notes: string[] = [];
    await expect(waiter(lock, 10, 0, never, (line) => notes.push(line))).rejects.toThrow(/timed out/i);
    expect(notes.join("\n")).toContain("queued behind 1 waiter(s)");
    expect(queueOf(lock)).toEqual([process.pid]);
  });

  it("drops the ticket of a waiter that died on this host and takes the lock", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    writeTicket(lock);
    await expect(waiter(lock, 10, 0)).resolves.toBe("ran");
    expect(queueOf(lock)).toEqual([]);
  });

  it("drops a ticket whose PID now belongs to a process that started after the ticket was written", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    writeTicket(lock, { pid: CHILD });
    const reused = { alive: () => true, startTime: () => Date.now() + 60_000 };
    await expect(withHeavyLock({ lock, lockWait: 0, poll: 10 }, () => "ran", never, noop, reused)).resolves.toBe("ran");
    expect(queueOf(lock)).toEqual([]);
  });

  it("keeps a ticket from another host and reports who blocks", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const ticket = writeTicket(lock, { host: `other-${os.hostname()}` });
    const notes: string[] = [];
    await expect(waiter(lock, 10, 0, never, (line) => notes.push(line))).rejects.toThrow(/timed out/i);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(ticket.host);
    expect(queueOf(lock)).toEqual([ticket.pid]);
  });

  it("keeps a ticket whose process cannot be checked", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    writeTicket(lock, { pid: CHILD });
    const unreadable = {
      alive: () => true,
      startTime: () => {
        throw new Error("access denied");
      },
    };
    await expect(withHeavyLock({ lock, lockWait: 0, poll: 10 }, () => "ran", never, noop, unreadable)).rejects.toThrow(
      /timed out/i,
    );
    expect(queueOf(lock)).toEqual([CHILD]);
  });

  it("removes its ticket when aborted and when it times out", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const holder = holdLock(lock);
    const controller = new AbortController();
    const aborted = waiter(lock, 10, 20_000, controller.signal);
    const expired = waiter(lock, 10, 400);
    await until(() => queueOf(lock).length === 2, "both tickets");
    controller.abort(new Error("Interrupted"));
    await expect(aborted).rejects.toThrow(/aborted/i);
    await expect(expired).rejects.toThrow(/timed out/i);
    expect(queueOf(lock)).toEqual([]);
    holder.release();
    await holder.run;
  });

  describe("with a stale holder", () => {
    function writeStaleHolder(lock: string) {
      const started = Date.parse("2026-12-19T10:00:00.000Z");
      addJob(lock, "running", {
        mode: "shared",
        slots: 3,
        pid: GONE,
        host: os.hostname(),
        command: '"node" "heavy-lock.mjs" "--" "npm" "run" "build"',
        startTime: new Date(started - 1000).toISOString(),
        child: { pid: CHILD, startTime: new Date(started).toISOString() },
      });
    }

    it("takes the lock over and runs when the queue holds only later waiters", async () => {
      const lock = path.join(tempDir(), "heavy.lock");
      writeStaleHolder(lock);
      const notes: string[] = [];
      let added = false;
      const preparing = withHeavyLock(
        { lock, lockWait: 0, poll: 10 },
        () => "ran",
        never,
        (line: string) => notes.push(line),
        {
          ...probes,
          alive: (pid: number) => {
            if (pid === GONE && !added) {
              added = true;
              writeTicket(lock, { host: `other-${os.hostname()}` });
            }
            return probes.alive(pid);
          },
        },
      );
      await expect(preparing).resolves.toBe("ran");
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("Took over heavy lock");
      expect(queueOf(lock)).toEqual([GONE]);
      expect(inspectLock(lock)).toEqual({ state: "free", holders: [] });
    });

    it("clears the stale holder but still waits for a waiter that is ahead", async () => {
      const lock = path.join(tempDir(), "heavy.lock");
      writeStaleHolder(lock);
      writeTicket(lock, { host: `other-${os.hostname()}` });
      const notes: string[] = [];
      await expect(waiter(lock, 10, 0, never, (line) => notes.push(line))).rejects.toThrow(/timed out/i);
      expect(notes[0]).toContain("Took over heavy lock");
      expect(notes[1]).toContain("queued behind 1 waiter(s)");
      expect(inspectLock(lock)).toEqual({ state: "free", holders: [] });
      expect(queueOf(lock)).toEqual([GONE]);
    });
  });

  it("lists the queue in order with --who-holds", () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const first = writeTicket(lock);
    const second = writeTicket(lock, { pid: process.pid });
    const lines: string[] = [];
    expect(reportLock(lock, (line: string) => lines.push(line))).toBe(0);
    expect(JSON.parse(lines[0])).toEqual({
      lock,
      state: "free",
      holders: [],
      queue: [
        { ...first, state: "stale" },
        { ...second, state: "waiting" },
      ],
    });
  });
});

const heavyScript = fileURLToPath(new URL("../scripts/maintainer/heavy-lock.mjs", import.meta.url));
const mergeScript = fileURLToPath(new URL("../scripts/maintainer/merge-pr.mjs", import.meta.url));
const foreignLock = /exists without a Codegraph holder record \(another lock tool, such as flock, may use it\)/;

async function until(condition: () => boolean, what: string) {
  const deadline = Date.now() + 15_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function isRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Records its start (and whether a.done already exists), then exits with `code` once `<name>.go` appears.
function childProgram(dir: string, name: string, code: number) {
  return `
    const fs = require("node:fs");
    const path = require("node:path");
    const file = (suffix) => path.join(${JSON.stringify(dir)}, ${JSON.stringify(name)} + suffix);
    fs.writeFileSync(file(".pid"), String(process.pid));
    fs.writeFileSync(file(".started"), String(fs.existsSync(path.join(${JSON.stringify(dir)}, "a.done"))));
    setTimeout(() => process.exit(99), 60000);
    const poll = () => {
      if (!fs.existsSync(file(".go"))) return setTimeout(poll, 20);
      fs.writeFileSync(file(".done"), "");
      process.exit(${code});
    };
    poll();
  `;
}

function startRunner(lock: string, program: string, ...flags: string[]) {
  const child = spawn(
    process.execPath,
    [heavyScript, "--lock", lock, "--poll-seconds", "1", ...flags, "--", "node", "-e", program],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  child.stdout.resume();
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once("close", (code, signal) => resolve({ code, signal })),
  );
  return {
    pid: child.pid ?? 0,
    exit,
    signal: (name: NodeJS.Signals) => child.kill(name),
    get stderr() {
      return stderr;
    },
  };
}

describe("heavy lock runner", () => {
  it("holds the lock while its command runs, makes a second runner wait, and passes the exit code through", async () => {
    const dir = tempDir();
    const lock = path.join(dir, "heavy.lock");
    const marker = (name: string) => path.join(dir, name);
    const a = startRunner(lock, childProgram(dir, "a", 7), "--slots", "1");
    await until(() => fs.existsSync(marker("a.started")), "the first command to start");
    const held = inspectLock(lock);
    expect(held).toMatchObject({ state: "held", holders: [{ pid: a.pid, host: os.hostname() }] });
    expect(JSON.stringify(held)).toContain("heavy-lock.mjs");

    const b = startRunner(lock, childProgram(dir, "b", 0));
    await until(() => b.stderr.includes("Waiting for heavy lock"), "the second runner to wait");
    expect(fs.existsSync(marker("b.started"))).toBe(false);
    expect(inspectLock(lock)).toMatchObject({ holders: [{ pid: a.pid }] });

    fs.writeFileSync(marker("a.go"), "");
    expect(await a.exit).toEqual({ code: 7, signal: null });
    await until(() => fs.existsSync(marker("b.started")), "the second command to start");
    expect(fs.readFileSync(marker("b.started"), "utf8")).toBe("true");
    expect(inspectLock(lock)).toMatchObject({ holders: [{ pid: b.pid }] });
    fs.writeFileSync(marker("b.go"), "");
    expect(await b.exit).toEqual({ code: 0, signal: null });

    expect(inspectLock(lock)).toEqual({ state: "free", holders: [] });
    expect(fs.existsSync(lock)).toBe(false);
  }, 30_000);

  it("releases the lock after a command that cannot start", async () => {
    const dir = tempDir();
    const lock = path.join(dir, "heavy.lock");
    const child = spawnSync(process.execPath, [heavyScript, "--lock", lock, "--", "codegraph-no-such-command"], {
      encoding: "utf8",
      windowsHide: true,
    });
    expect(child.status).toBe(1);
    expect(child.stderr).toMatch(/ENOENT/);
    expect(inspectLock(lock)).toEqual({ state: "free", holders: [] });
  });

  it("stops its command and releases the lock when interrupted", async () => {
    const dir = tempDir();
    const lock = path.join(dir, "heavy.lock");
    const options = parseHeavyArgs(["--lock", lock, "--", "node", "-e", childProgram(dir, "a", 0)], {}, dir, dir);
    if (options.mode !== "run") throw new Error("Expected a run");
    const interrupt = new AbortController();
    const running = runHeavy(options, { signal: interrupt.signal, notify: () => {}, env: process.env });
    await until(() => fs.existsSync(path.join(dir, "a.started")), "the command to start");
    expect(inspectLock(lock)).toMatchObject({ state: "held" });
    interrupt.abort(Object.assign(new Error("Interrupted (SIGTERM)."), { signal: "SIGTERM" }));
    await expect(running).rejects.toThrow("Interrupted (SIGTERM).");
    expect(isRunning(Number(fs.readFileSync(path.join(dir, "a.pid"), "utf8")))).toBe(false);
    expect(inspectLock(lock)).toEqual({ state: "free", holders: [] });
  }, 30_000);

  // Node on Windows ends a process that receives SIGINT or SIGTERM from another process without
  // running handlers, so real signal delivery is only observable on POSIX.
  it.skipIf(process.platform === "win32").each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "forwards %s to its command and releases the lock",
    async (name, code) => {
      const dir = tempDir();
      const lock = path.join(dir, "heavy.lock");
      const runner = startRunner(lock, childProgram(dir, "a", 0));
      await until(() => fs.existsSync(path.join(dir, "a.started")), "the command to start");
      runner.signal(name);
      expect(await runner.exit).toEqual({ code, signal: null });
      expect(isRunning(Number(fs.readFileSync(path.join(dir, "a.pid"), "utf8")))).toBe(false);
      expect(inspectLock(lock)).toEqual({ state: "free", holders: [] });
    },
    30_000,
  );

  it("separates runner options from the command it runs", () => {
    const root = tempDir();
    const lock = path.join(root, "chosen.lock");
    const parse = (...args: string[]) => parseHeavyArgs(args, { CODEGRAPH_MERGE_LOCK: "env.lock" }, root, root);
    expect(parse("--lock", "chosen.lock", "--wait-seconds", "5", "--", "node", "--version")).toMatchObject({
      mode: "run",
      lockMode: "shared",
      slots: 3,
      lock,
      lockWait: 5000,
      command: "node",
      args: ["--version"],
    });
    expect(parse("npm", "run", "build", "--", "--lock", "x")).toMatchObject({
      lock: path.join(root, "env.lock"),
      command: "npm",
      args: ["run", "build", "--", "--lock", "x"],
    });
    expect(parse("--lock=chosen.lock", "git", "--help")).toMatchObject({ lock, command: "git", args: ["--help"] });
    expect(parse("--exclusive", "--slots", "2", "node", "--exclusive")).toMatchObject({
      lockMode: "exclusive",
      slots: 2,
      args: ["--exclusive"],
    });
    const env = { CODEGRAPH_HEAVY_SLOTS: "4" };
    expect(parseHeavyArgs(["git", "--help"], env)).toMatchObject({ lockMode: "shared", slots: 4 });
    expect(parseHeavyArgs(["--slots=2", "git"], env)).toMatchObject({ slots: 2 });
    expect(parseMergeArgs([branch, title, "pr.md"], env)).toMatchObject({ slots: 4 });
    expect(parseMergeArgs([branch, title, "pr.md", "--slots", "2"], env)).toMatchObject({ slots: 2 });
    for (const value of ["0", "-1", "2.5", "9007199254740992"]) {
      expect(() => parse(`--slots=${value}`, "git")).toThrow(/positive integer/);
    }
    expect(() => parseHeavyArgs(["git"], { CODEGRAPH_HEAVY_SLOTS: "bad" })).toThrow(/CODEGRAPH_HEAVY_SLOTS/);
    expect(() => parse("--who-holds", "--exclusive")).toThrow(/only --lock/);
    expect(parse("--who-holds", "--lock", "chosen.lock")).toEqual({ mode: "who-holds", lock });
    expect(() => parse("--who-holds", "node")).toThrow(/only --lock/);
    expect(() => parse("--lock", "chosen.lock")).toThrow(/Provide a command/);
    expect(() => parse("--poll-seconds", "0", "node")).toThrow(/poll-seconds/);
  });
});

describe("lock file without a holder record", () => {
  it.each([
    ["empty", ""],
    ["not JSON", "flock\n"],
    ["JSON without a record", "null"],
  ])("is reported and left untouched by the merge flow and both --who-holds commands (%s)", async (_label, content) => {
    const run = fixture();
    const { lock } = run.options;
    fs.writeFileSync(lock, content);

    expect(() => reportLock(lock)).toThrow(foreignLock);
    await expect(run.execute()).rejects.toThrow(foreignLock);
    expect(run.count("npm run build")).toBe(0);
    expect(run.count("npm run test:affected")).toBe(0);
    expect(run.uploads).toEqual([]);
    for (const script of [heavyScript, mergeScript]) {
      const holds = spawnSync(process.execPath, [script, "--who-holds", "--lock", lock], {
        encoding: "utf8",
        windowsHide: true,
      });
      expect(holds.status).toBe(1);
      expect(holds.stderr).toMatch(foreignLock);
      expect(holds.stderr).toContain(lock);
      expect(holds.stderr).not.toMatch(/JSON input|Unexpected token/);
    }
    const heavy = spawnSync(process.execPath, [heavyScript, "--lock", lock, "--", "node", "-e", "process.exit(0)"], {
      encoding: "utf8",
      windowsHide: true,
    });
    expect(heavy.status).toBe(1);
    expect(heavy.stderr).toMatch(foreignLock);
    expect(fs.readFileSync(lock, "utf8")).toBe(content);
    expect(fs.existsSync(`${lock}.holder.json`)).toBe(false);
  });
});

describe("legacy lock cutover", () => {
  function writeLegacy(lock: string, kind: string, pid: number) {
    const file = kind === "holder" ? lock : path.join(`${lock}.queue`, "0000000000000001-legacy.json");
    const record = JSON.stringify({
      pid,
      host: os.hostname(),
      command: "old runner",
      startTime: new Date().toISOString(),
    });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, record);
    return { file, record };
  }

  it.each(["holder", "queue ticket"])("waits for a live legacy %s without modifying it", async (kind) => {
    const options = { ...optionsFor(tempDir()), lockWait: 3000, poll: 10 };
    const { lock } = options;
    const { file, record } = writeLegacy(lock, kind, process.pid);
    const notes: string[] = [];
    const waiting = withHeavyLock(
      options,
      () => "ran",
      new AbortController().signal,
      (note: string) => notes.push(note),
    );
    try {
      expect(notes[0]).toContain(`Legacy heavy lock ${kind}`);
      expect(inspectLock(lock).state).toBe("free");
      const reports: string[] = [];
      expect(reportLock(lock, (text: string) => reports.push(text))).toBe(0);
      expect(JSON.parse(reports[0])).toMatchObject({ state: "held", legacy: { file, kind, mode: "exclusive" } });
      expect(fs.readFileSync(file, "utf8")).toBe(record);
    } finally {
      fs.unlinkSync(file); // simulate the legacy runner releasing its own record
      await expect(waiting).resolves.toBe("ran");
    }
  });

  it.each([
    ["holder", /old runner's --clear-stale/],
    ["queue ticket", /remove that old queue ticket only after verifying/],
  ] as const)("reports how to clear a stale legacy %s and never deletes it", async (kind, remedy) => {
    const options = optionsFor(tempDir());
    const { file, record } = writeLegacy(options.lock, kind, 2 ** 31 - 1);
    await expect(
      withHeavyLock(
        options,
        () => "ran",
        new AbortController().signal,
        () => {},
      ),
    ).rejects.toThrow(remedy);
    const result = clearStaleLock(options.lock);
    expect(result.cleared).toBe(false);
    expect(result.reason).toMatch(remedy);
    expect(fs.readFileSync(file, "utf8")).toBe(record);
  });
});

describe("--clear-stale", () => {
  it("has nothing to clear when the lock is free", () => {
    expect(clearStaleLock(path.join(tempDir(), "heavy.lock")).cleared).toBe(false);
  });

  it("is accepted alone with --lock by both commands", () => {
    const root = tempDir();
    const lock = path.join(root, "chosen.lock");
    expect(parseHeavyArgs(["--clear-stale", "--lock", "chosen.lock"], {}, root, root)).toEqual({
      mode: "clear-stale",
      lock,
    });
    expect(parseMergeArgs(["--clear-stale", "--lock", "chosen.lock"], {}, root, root)).toEqual({
      mode: "clear-stale",
      lock,
    });
    expect(() => parseHeavyArgs(["--clear-stale", "node"], {}, root, root)).toThrow(
      /--clear-stale accepts only --lock/,
    );
    expect(() => parseHeavyArgs(["--clear-stale", "--who-holds"], {}, root, root)).toThrow(/accepts only --lock/);
    expect(() => parseMergeArgs(["--clear-stale", "--finish"], {}, root, root)).toThrow(
      /--clear-stale accepts only --lock/,
    );
    expect(() => parseMergeArgs(["--clear-stale", "branch", "t", "b.md"], {}, root, root)).toThrow(
      /accepts only --lock/,
    );
  });

  it.each([heavyScript, mergeScript])(
    "clears a dead holder and refuses a live one from the command line of %s",
    (script) => {
      const lock = path.join(tempDir(), "heavy.lock");
      const run = () =>
        spawnSync(process.execPath, [script, "--clear-stale", "--lock", lock], {
          encoding: "utf8",
          windowsHide: true,
        });
      const holder = {
        mode: "shared",
        slots: 3,
        host: os.hostname(),
        command: "node",
        startTime: new Date().toISOString(),
        child: null,
      };
      addJob(lock, "running", { ...holder, pid: 2 ** 31 - 1 });
      const cleared = run();
      expect(cleared.status).toBe(0);
      expect(cleared.stdout).toMatch(/Cleared stale heavy lock/);
      expect(cleared.stderr).toBe("");
      expect(inspectLock(lock).state).toBe("free");

      addJob(lock, "running", { ...holder, pid: process.pid });
      const refused = run();
      expect(refused.status).toBe(1);
      expect(refused.stdout).toMatch(/held by a live process/);
      expect(inspectLock(lock).holders).toMatchObject([{ pid: process.pid }]);
    },
    60_000,
  );
});
