import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FIXTURE_CHECKS,
  FIXTURE_DOCS,
  classifyConflict,
  parseHeavyArgs,
  parseMergeArgs,
} from "../scripts/maintainer/merge-pr-lib.mjs";
import {
  clearStaleLock,
  inspectLock,
  processStartTime,
  reportLock,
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
};

function fixture(state: FakeState = {}, ...flags: string[]) {
  const root = tempDir();
  const options = optionsFor(root, ...flags);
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

  function git(args: string[]) {
    switch (args[0]) {
      case "rev-parse": {
        if (args[1] === "--show-prefix") return result();
        if (args[1] === "--git-path") return result(args[2]);
        if (args[1].endsWith("^{tree}")) return result(state.committedTreeChanged ? original : generated);
        return result(args[1] === "HEAD" ? head : main);
      }
      case "write-tree":
        return result(++treeWrites % 2 ? rebased : generated);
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
        if (args.includes("--name-only")) return result("src/feature.ts\0");
        if (args.includes("packages/codegraph-native")) return result();
        if (args.some((arg) => arg.startsWith(":(exclude)"))) return result("", state.inputsChanged ? 1 : 0);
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
      expect(inspectLock(options.lock)).toMatchObject({ state: "held", holder: { pid: process.pid } });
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
    expect(inspectLock(run.options.lock)).toEqual({ state: "free" });
  });

  it.each([{ conflicts: [FIXTURE_DOCS[0], "src/parser.ts"] }, { conflicts: [FIXTURE_DOCS[0]], notRebasing: true }])(
    "stops rather than editing conflicts without an exclusively generated active rebase: %j",
    async (state) => {
      const run = fixture(state);
      await expect(run.execute()).rejects.toThrow(/manual rebase/i);
      expect(run.mainCopied).toEqual([]);
      expect(run.uploads).toEqual([]);
      expect(inspectLock(run.options.lock)).toEqual({ state: "free" });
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
});

describe("heavy lock", () => {
  it("publishes a readable holder, excludes a second job and clears the record on interruption", async () => {
    const options = optionsFor(tempDir());
    const controller = new AbortController();
    const notify = () => {};
    await expect(
      withHeavyLock(
        options,
        async () => {
          const sidecar = `${options.lock}.holder.json`;
          const observed = JSON.parse(fs.readFileSync(sidecar, "utf8"));
          expect(observed).toMatchObject({
            pid: process.pid,
            host: os.hostname(),
            command: expect.stringContaining("vitest"),
          });
          expect(Date.parse(String(observed.startTime))).toBeGreaterThan(0);
          expect(inspectLock(options.lock)).toEqual({ state: "held", holder: observed });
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
    expect(inspectLock(options.lock)).toEqual({ state: "free" });
  });

  it("reports a dead holder without stealing or deleting its lock", async () => {
    const options = optionsFor(tempDir());
    const holder = {
      pid: 2 ** 31 - 1,
      host: os.hostname(),
      command: "npm run check:pr",
      startTime: new Date().toISOString(),
    };
    const record = JSON.stringify(holder);
    fs.writeFileSync(options.lock, record);
    fs.linkSync(options.lock, `${options.lock}.holder.json`);
    expect(inspectLock(options.lock)).toEqual({ state: "stale", holder });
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
    expect(fs.readFileSync(options.lock, "utf8")).toBe(record);
    expect(fs.readFileSync(`${options.lock}.holder.json`, "utf8")).toBe(record);
  });

  it("retries a lock record read that fails with a transient sharing violation", () => {
    const options = optionsFor(tempDir());
    const holder = {
      pid: process.pid,
      host: os.hostname(),
      command: "npm run build",
      startTime: new Date().toISOString(),
    };
    fs.writeFileSync(`${options.lock}.holder.json`, JSON.stringify(holder));
    const realRead = fs.readFileSync;
    let failures = 0;
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation(((
      file: fs.PathOrFileDescriptor,
      ...rest: unknown[]
    ) => {
      if (String(file).endsWith(".holder.json") && failures < 3) {
        failures += 1;
        throw Object.assign(new Error("EPERM: operation not permitted"), { code: failures === 2 ? "EBUSY" : "EPERM" });
      }
      return Reflect.apply(realRead, fs, [file, ...rest]);
    }) as typeof fs.readFileSync);
    try {
      expect(inspectLock(options.lock)).toEqual({ state: "held", holder });
      expect(failures).toBe(3);
    } finally {
      spy.mockRestore();
    }
  });

  it("still reports a lock record that stays unreadable", () => {
    const options = optionsFor(tempDir());
    fs.writeFileSync(`${options.lock}.holder.json`, "{}");
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation(() => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    });
    try {
      expect(() => inspectLock(options.lock)).toThrow(/EACCES/);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("stale holder takeover", () => {
  const RUNNER = 2 ** 31 - 1;
  const CHILD = 2 ** 31 - 2;
  const spawned = Date.parse("2026-12-19T10:00:00.000Z");

  function writeHolder(lock: string, overrides: Record<string, unknown> = {}) {
    const holder = {
      pid: RUNNER,
      host: os.hostname(),
      command: '"node" "heavy-lock.mjs" "--" "npm" "run" "build"',
      startTime: new Date(spawned - 1000).toISOString(),
      child: { pid: CHILD, startTime: new Date(spawned).toISOString() },
      ...overrides,
    };
    const record = JSON.stringify(holder);
    fs.writeFileSync(lock, record);
    fs.linkSync(lock, `${lock}.holder.json`);
    return { holder, record };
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
          holder: { pid: process.pid },
        });
        return "ran";
      },
      new AbortController().signal,
      (line: string) => notes.push(line),
      probes,
    );
    return { run, notes, entered: () => entered };
  }

  function untouched(lock: string, record: string) {
    expect(fs.readFileSync(lock, "utf8")).toBe(record);
    expect(fs.readFileSync(`${lock}.holder.json`, "utf8")).toBe(record);
  }

  it("takes over when the runner and its child are both dead, and says whose lock it took", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const { holder } = writeHolder(lock);
    const { run, notes, entered } = await acquire(lock, table({ [process.pid]: 0 }));
    await expect(run).resolves.toBe("ran");
    expect(entered()).toBe(true);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("Took over heavy lock");
    expect(notes[0]).toContain(JSON.stringify(holder));
    expect(inspectLock(lock)).toEqual({ state: "free" });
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

  it("refuses a record from an older runner that names no child", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const { record } = writeHolder(lock, { child: undefined });
    const { run, entered } = await acquire(lock, table({ [process.pid]: 0 }));
    await expect(run).rejects.toThrow(/stale lock holder.*names no child/is);
    expect(entered()).toBe(false);
    untouched(lock, record);
  });

  it.each([
    ["a null child", null],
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

  it("does not remove a lock that a competing waiter took over while the child was being checked", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    writeHolder(lock);
    const rival = {
      pid: process.pid,
      host: os.hostname(),
      command: '"node" "rival"',
      startTime: new Date().toISOString(),
    };
    const replacement = JSON.stringify(rival);
    const probes = {
      alive: (pid: number) => {
        if (pid !== CHILD) return pid === process.pid;
        // The rival replaces the stale holder after this waiter has read it.
        fs.unlinkSync(`${lock}.holder.json`);
        fs.unlinkSync(lock);
        fs.writeFileSync(lock, replacement);
        fs.linkSync(lock, `${lock}.holder.json`);
        return false;
      },
      startTime: () => spawned,
    };
    const { run, entered } = await acquire(lock, probes);
    await expect(run).rejects.toThrow(/timed out/i);
    expect(entered()).toBe(false);
    untouched(lock, replacement);
  });

  describe("--clear-stale", () => {
    const never = () => {
      throw new Error("The process list must not be read");
    };
    const clear = (lock: string, probes: Probes) => clearStaleLock(lock, { ...probes, commandLines: never });

    it("clears a record whose child is gone without reading the process list", () => {
      const lock = path.join(tempDir(), "heavy.lock");
      writeHolder(lock);
      expect(clear(lock, table({})).cleared).toBe(true);
      expect(inspectLock(lock)).toEqual({ state: "free" });
    });

    it("clears a record whose child PID was reused by another process", () => {
      const lock = path.join(tempDir(), "heavy.lock");
      writeHolder(lock);
      expect(clear(lock, table({ [CHILD]: spawned + 60_000 })).cleared).toBe(true);
    });

    it("refuses a record whose child is still running", () => {
      const lock = path.join(tempDir(), "heavy.lock");
      const { record } = writeHolder(lock);
      const result = clear(lock, table({ [CHILD]: spawned }));
      expect(result.cleared).toBe(false);
      expect(result.reason).toMatch(new RegExp(`child PID ${CHILD} is still running`));
      untouched(lock, record);
    });

    it("refuses a record on another host and a record whose runner is alive", () => {
      const lock = path.join(tempDir(), "heavy.lock");
      const { record } = writeHolder(lock, { host: `other-${os.hostname()}` });
      expect(clear(lock, table({})).reason).toMatch(/held by host other-/);
      untouched(lock, record);
      const alive = path.join(tempDir(), "heavy.lock");
      writeHolder(alive);
      expect(clear(alive, table({ [RUNNER]: 0 })).reason).toMatch(/held by a live process/);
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
      const { holder } = inspectLock(lock);
      expect(holder).toMatchObject({ pid: process.pid, child: { pid: childPid } });
      expect(JSON.parse(fs.readFileSync(lock, "utf8"))).toEqual(holder);
      const started = Date.parse(holder.child.startTime);
      expect(started).toBeGreaterThanOrEqual(before);
      expect(started).toBeLessThanOrEqual(Date.now());
      fs.writeFileSync(path.join(dir, "a.go"), "");
      await expect(running).resolves.toBe(0);
      expect(inspectLock(lock)).toEqual({ state: "free" });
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

  const queueOf = (lock: string) => (fs.existsSync(`${lock}.queue`) ? fs.readdirSync(`${lock}.queue`) : []);

  function writeTicket(lock: string, name: string, overrides: Record<string, unknown> = {}) {
    fs.mkdirSync(`${lock}.queue`, { recursive: true });
    const ticket = {
      pid: GONE,
      host: os.hostname(),
      command: '"node" "heavy-lock.mjs" "--" "npm" "run" "build"',
      startTime: new Date().toISOString(),
      ...overrides,
    };
    fs.writeFileSync(path.join(`${lock}.queue`, `${name}.json`), JSON.stringify(ticket));
    return ticket;
  }

  // Takes the lock and keeps it until `release()`.
  function holdLock(lock: string) {
    const { promise, resolve: release } = Promise.withResolvers<void>();
    const run = withHeavyLock({ lock, lockWait: 0, poll: 10 }, () => promise, never, noop, probes);
    expect(inspectLock(lock, probes.alive).state).toBe("held");
    return { release, run };
  }

  function waiter(lock: string, poll: number, lockWait: number, signal = never, notify: (line: string) => void = noop) {
    return withHeavyLock({ lock, lockWait, poll }, () => "ran", signal, notify, probes);
  }

  it("hands the lock to waiters in arrival order, even when a later one polls more often", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const holder = holdLock(lock);
    const order: string[] = [];
    const arrive = (name: string, poll: number) =>
      withHeavyLock(
        { lock, lockWait: 20_000, poll },
        () => {
          order.push(name);
        },
        never,
        noop,
        probes,
      );
    const waiting = [arrive("A", 60), arrive("B", 30), arrive("C", 2)];
    expect(queueOf(lock)).toHaveLength(3);
    expect(queueOf(lock)).toEqual([...queueOf(lock)].sort());
    holder.release();
    await holder.run;
    await Promise.all(waiting);
    expect(order).toEqual(["A", "B", "C"]);
    expect(queueOf(lock)).toEqual([]);
    expect(inspectLock(lock)).toEqual({ state: "free" });
  });

  it("waits behind a live waiter that arrived earlier although the lock is free", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    writeTicket(lock, "0000000000000001-early", { pid: process.pid });
    const notes: string[] = [];
    await expect(waiter(lock, 10, 0, never, (line) => notes.push(line))).rejects.toThrow(/timed out/i);
    expect(notes.join("\n")).toContain("queued behind 1 waiter(s)");
    expect(queueOf(lock)).toEqual(["0000000000000001-early.json"]);
  });

  it("drops the ticket of a waiter that died on this host and takes the lock", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    writeTicket(lock, "0000000000000001-dead");
    await expect(waiter(lock, 10, 0)).resolves.toBe("ran");
    expect(queueOf(lock)).toEqual([]);
  });

  it("drops a ticket whose PID now belongs to a process that started after the ticket was written", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    writeTicket(lock, "0000000000000001-reused", { pid: CHILD });
    const reused = { alive: () => true, startTime: () => Date.now() + 60_000 };
    await expect(withHeavyLock({ lock, lockWait: 0, poll: 10 }, () => "ran", never, noop, reused)).resolves.toBe("ran");
    expect(queueOf(lock)).toEqual([]);
  });

  it("keeps a ticket from another host and reports who blocks", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const ticket = writeTicket(lock, "0000000000000001-remote", { host: `other-${os.hostname()}` });
    const notes: string[] = [];
    await expect(waiter(lock, 10, 0, never, (line) => notes.push(line))).rejects.toThrow(/timed out/i);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(JSON.stringify(ticket));
    expect(queueOf(lock)).toEqual(["0000000000000001-remote.json"]);
  });

  it("keeps a ticket whose process cannot be checked", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    writeTicket(lock, "0000000000000001-unknown", { pid: CHILD });
    const unreadable = {
      alive: () => true,
      startTime: () => {
        throw new Error("access denied");
      },
    };
    await expect(withHeavyLock({ lock, lockWait: 0, poll: 10 }, () => "ran", never, noop, unreadable)).rejects.toThrow(
      /timed out/i,
    );
    expect(queueOf(lock)).toEqual(["0000000000000001-unknown.json"]);
  });

  it("refuses a malformed ticket by name and leaves it in place", async () => {
    const lock = path.join(tempDir(), "heavy.lock");
    fs.mkdirSync(`${lock}.queue`);
    fs.writeFileSync(path.join(`${lock}.queue`, "0000000000000001-bad.json"), "not json");
    await expect(waiter(lock, 10, 0)).rejects.toThrow(/0000000000000001-bad\.json is not a valid queue ticket/);
    expect(queueOf(lock)).toEqual(["0000000000000001-bad.json"]);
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
      const record = JSON.stringify({
        pid: GONE,
        host: os.hostname(),
        command: '"node" "heavy-lock.mjs" "--" "npm" "run" "build"',
        startTime: new Date(started - 1000).toISOString(),
        child: { pid: CHILD, startTime: new Date(started).toISOString() },
      });
      fs.writeFileSync(lock, record);
      fs.linkSync(lock, `${lock}.holder.json`);
    }

    it("takes the lock over and runs when the queue holds only later waiters", async () => {
      const lock = path.join(tempDir(), "heavy.lock");
      writeStaleHolder(lock);
      writeTicket(lock, "9999999999999999-later", { host: `other-${os.hostname()}` });
      const notes: string[] = [];
      await expect(waiter(lock, 10, 0, never, (line) => notes.push(line))).resolves.toBe("ran");
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("Took over heavy lock");
      expect(queueOf(lock)).toEqual(["9999999999999999-later.json"]);
      expect(inspectLock(lock)).toEqual({ state: "free" });
    });

    it("clears the stale holder but still waits for a waiter that is ahead", async () => {
      const lock = path.join(tempDir(), "heavy.lock");
      writeStaleHolder(lock);
      writeTicket(lock, "0000000000000001-ahead", { host: `other-${os.hostname()}` });
      const notes: string[] = [];
      await expect(waiter(lock, 10, 0, never, (line) => notes.push(line))).rejects.toThrow(/timed out/i);
      expect(notes[0]).toContain("Took over heavy lock");
      expect(notes[1]).toContain("queued behind 1 waiter(s)");
      expect(inspectLock(lock)).toEqual({ state: "free" });
      expect(queueOf(lock)).toEqual(["0000000000000001-ahead.json"]);
    });
  });

  it("lists the queue in order with --who-holds", () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const second = writeTicket(lock, "0000000000000002-second", { pid: process.pid });
    const first = writeTicket(lock, "0000000000000001-first");
    const lines: string[] = [];
    expect(reportLock(lock, (line: string) => lines.push(line))).toBe(0);
    expect(JSON.parse(lines[0])).toEqual({
      lock,
      state: "free",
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
    const a = startRunner(lock, childProgram(dir, "a", 7));
    await until(() => fs.existsSync(marker("a.started")), "the first command to start");
    const held = inspectLock(lock);
    expect(held).toMatchObject({ state: "held", holder: { pid: a.pid, host: os.hostname() } });
    expect(JSON.stringify(held)).toContain("heavy-lock.mjs");

    const b = startRunner(lock, childProgram(dir, "b", 0));
    await until(() => b.stderr.includes("Waiting for heavy lock"), "the second runner to wait");
    expect(fs.existsSync(marker("b.started"))).toBe(false);
    expect(inspectLock(lock)).toMatchObject({ holder: { pid: a.pid } });

    fs.writeFileSync(marker("a.go"), "");
    expect(await a.exit).toEqual({ code: 7, signal: null });
    await until(() => fs.existsSync(marker("b.started")), "the second command to start");
    expect(fs.readFileSync(marker("b.started"), "utf8")).toBe("true");
    expect(inspectLock(lock)).toMatchObject({ holder: { pid: b.pid } });
    fs.writeFileSync(marker("b.go"), "");
    expect(await b.exit).toEqual({ code: 0, signal: null });

    expect(inspectLock(lock)).toEqual({ state: "free" });
    expect(fs.existsSync(lock)).toBe(false);
    expect(fs.existsSync(`${lock}.holder.json`)).toBe(false);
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
    expect(inspectLock(lock)).toEqual({ state: "free" });
    expect(fs.existsSync(`${lock}.holder.json`)).toBe(false);
  });

  it("stops its command and releases the lock when interrupted", async () => {
    const dir = tempDir();
    const options = parseHeavyArgs(
      ["--lock", path.join(dir, "heavy.lock"), "--", "node", "-e", childProgram(dir, "a", 0)],
      {},
      dir,
      dir,
    );
    if (options.mode !== "run") throw new Error("Expected a run");
    const interrupt = new AbortController();
    const running = runHeavy(options, { signal: interrupt.signal, notify: () => {}, env: process.env });
    await until(() => fs.existsSync(path.join(dir, "a.started")), "the command to start");
    expect(inspectLock(options.lock)).toMatchObject({ state: "held" });
    interrupt.abort(Object.assign(new Error("Interrupted (SIGTERM)."), { signal: "SIGTERM" }));
    await expect(running).rejects.toThrow("Interrupted (SIGTERM).");
    expect(isRunning(Number(fs.readFileSync(path.join(dir, "a.pid"), "utf8")))).toBe(false);
    expect(inspectLock(options.lock)).toEqual({ state: "free" });
    expect(fs.existsSync(`${options.lock}.holder.json`)).toBe(false);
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
      expect(inspectLock(lock)).toEqual({ state: "free" });
      expect(fs.existsSync(`${lock}.holder.json`)).toBe(false);
    },
    30_000,
  );

  it("separates runner options from the command it runs", () => {
    const root = tempDir();
    const lock = path.join(root, "chosen.lock");
    const parse = (...args: string[]) => parseHeavyArgs(args, { CODEGRAPH_MERGE_LOCK: "env.lock" }, root, root);
    expect(parse("--lock", "chosen.lock", "--wait-seconds", "5", "--", "node", "--version")).toMatchObject({
      mode: "run",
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

    expect(() => inspectLock(lock)).toThrow(foreignLock);
    await expect(run.execute()).rejects.toThrow(foreignLock);
    expect(run.count("git fetch")).toBe(0);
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

describe("--clear-stale", () => {
  const runner = [
    "C:\\Program Files\\nodejs\\node.exe",
    "E:\\repo\\scripts\\maintainer\\heavy-lock.mjs",
    "--lock",
    "E:\\tmp\\a b.lock",
    "--",
    "npm",
    "run",
    "build",
  ];
  // Same encoding as the holder record written by withHeavyLock.
  const recorded = runner.map((arg) => JSON.stringify(arg)).join(" ");
  // The same process as the operating system lists it: only arguments with spaces are quoted.
  const listed = `"${runner[0]}" ${runner[1]} --lock "${runner[3]}" -- npm run build`;
  const unrelated = [
    "node E:\\repo\\scripts\\maintainer\\heavy-lock.mjs --lock E:\\tmp\\a.lock -- npm run test",
    "ps -eo args=",
  ];

  function writeHolder(lock: string, overrides: Record<string, unknown> = {}) {
    const holder = {
      pid: 2 ** 31 - 1,
      host: os.hostname(),
      command: recorded,
      startTime: new Date().toISOString(),
      ...overrides,
    };
    fs.writeFileSync(lock, JSON.stringify(holder));
    fs.linkSync(lock, `${lock}.holder.json`);
    return holder;
  }
  const present = (lock: string) => [fs.existsSync(lock), fs.existsSync(`${lock}.holder.json`)];
  const never = () => {
    throw new Error("The process list must not be read");
  };

  it("removes the lock and its holder record when the holder is dead and nothing runs its command line", () => {
    const lock = path.join(tempDir(), "heavy.lock");
    writeHolder(lock);
    const result = clearStaleLock(lock, { alive: () => false, commandLines: () => unrelated });
    expect(result.cleared).toBe(true);
    expect(result.reason).toContain(lock);
    expect(present(lock)).toEqual([false, false]);
    expect(inspectLock(lock)).toEqual({ state: "free" });
  });

  it("removes a lock whose holder record sidecar is already gone", () => {
    const lock = path.join(tempDir(), "heavy.lock");
    writeHolder(lock);
    fs.unlinkSync(`${lock}.holder.json`);
    expect(clearStaleLock(lock, { alive: () => false, commandLines: () => [] }).cleared).toBe(true);
    expect(present(lock)).toEqual([false, false]);
  });

  it("refuses when the holder is dead but a live process still has its command line", () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const holder = writeHolder(lock);
    const record = fs.readFileSync(lock, "utf8");
    const result = clearStaleLock(lock, { alive: () => false, commandLines: () => [...unrelated, listed] });
    expect(result.cleared).toBe(false);
    expect(result.reason).toMatch(/still has its command line/);
    expect(present(lock)).toEqual([true, true]);
    expect(fs.readFileSync(lock, "utf8")).toBe(record);
    expect(inspectLock(lock, () => false)).toEqual({ state: "stale", holder });
  });

  it("refuses a holder on another host without reading the process list", () => {
    const lock = path.join(tempDir(), "heavy.lock");
    writeHolder(lock, { host: `other-${os.hostname()}` });
    const result = clearStaleLock(lock, { alive: () => false, commandLines: never });
    expect(result.cleared).toBe(false);
    expect(result.reason).toMatch(/held by host other-/);
    expect(present(lock)).toEqual([true, true]);
  });

  it("refuses a live holder without reading the process list", () => {
    const lock = path.join(tempDir(), "heavy.lock");
    writeHolder(lock, { pid: process.pid });
    const result = clearStaleLock(lock, { alive: () => true, commandLines: never });
    expect(result.cleared).toBe(false);
    expect(result.reason).toMatch(/held by a live process/);
    expect(present(lock)).toEqual([true, true]);
  });

  it("has nothing to clear when the lock is free", () => {
    const lock = path.join(tempDir(), "heavy.lock");
    expect(clearStaleLock(lock, { alive: () => false, commandLines: never }).cleared).toBe(false);
  });

  it.each([
    ["empty", ""],
    ["not JSON", "flock\n"],
    ["JSON without a record", "null"],
  ])("refuses a lock file without a holder record and leaves it alone (%s)", (_label, content) => {
    const lock = path.join(tempDir(), "heavy.lock");
    fs.writeFileSync(lock, content);
    expect(() => clearStaleLock(lock, { alive: () => false, commandLines: () => [] })).toThrow(foreignLock);
    expect(fs.readFileSync(lock, "utf8")).toBe(content);
    expect(fs.existsSync(`${lock}.holder.json`)).toBe(false);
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

  it("sees a surviving process through the real process list", () => {
    const lock = path.join(tempDir(), "heavy.lock");
    const args = ["-e", "setTimeout(() => {}, 60000)", `codegraph-surviving-job-${process.pid}`];
    const child = spawn(process.execPath, args, { stdio: "ignore", windowsHide: true });
    try {
      writeHolder(lock, { command: [process.execPath, ...args].map((arg) => JSON.stringify(arg)).join(" ") });
      const result = clearStaleLock(lock, { alive: () => false });
      expect(result.cleared).toBe(false);
      expect(result.reason).toMatch(/still has its command line/);
      expect(present(lock)).toEqual([true, true]);
    } finally {
      child.kill();
    }
  }, 60_000);

  // Uses the real process list (ps, or PowerShell on Windows) and a PID no process has.
  it.each([heavyScript, mergeScript])(
    "clears a dead holder and refuses a live one from the command line of %s",
    (script) => {
      const lock = path.join(tempDir(), "heavy.lock");
      const run = () =>
        spawnSync(process.execPath, [script, "--clear-stale", "--lock", lock], {
          encoding: "utf8",
          windowsHide: true,
        });
      writeHolder(lock, { command: `"node" "codegraph-test-no-such-holder-${process.pid}"` });
      const cleared = run();
      expect(cleared.status).toBe(0);
      expect(cleared.stdout).toMatch(/Cleared stale heavy lock/);
      expect(present(lock)).toEqual([false, false]);

      writeHolder(lock, { pid: process.pid });
      const refused = run();
      expect(refused.status).toBe(1);
      expect(refused.stdout).toMatch(/held by a live process/);
      expect(present(lock)).toEqual([true, true]);
    },
    60_000,
  );
});
