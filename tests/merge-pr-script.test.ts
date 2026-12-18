import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FIXTURE_DOCS, classifyConflict, parseMergeArgs } from "../scripts/maintainer/merge-pr-lib.mjs";
import { inspectLock, withHeavyLock } from "../scripts/maintainer/merge-pr-runtime.mjs";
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
const gatePrefix = `> @lzehrung/codegraph@3.8.0 test:native:required
 RUN  v4.1.0
 Test Files 15 passed (15)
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
  gateLog?: string;
  isolatedFails?: boolean;
  dirty?: "initial" | "gate";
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
  let dirty = state.dirty === "initial";
  let merged = false;
  let pushes = 0;
  let gated = 0;
  let rebases = 0;
  let ciPolls = 0;
  let releasePolls = 0;
  let pendingConflicts: string[] = [];
  let mainCopied: string[] = [];
  const attempted: string[] = [];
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
        return result(args[1] === "HEAD" ? head : main);
      }
      case "check-ref-format":
      case "fetch":
      case "reset":
      case "add":
      case "branch":
        return result();
      case "symbolic-ref":
        return result(`refs/heads/${branch}\n`);
      case "status":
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

  async function run(command: string, args: string[], runOptions: { log?: string }) {
    attempted.push([command, ...args].join(" "));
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
    }
    if (args[1] === "check:pr") {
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

  it("regenerates and commits after a generated-only conflict, then gates and merges the resulting SHA", async () => {
    const run = fixture({ conflicts: [FIXTURE_DOCS[1]], draft: true });
    await run.execute();
    expect(run.mainCopied).toEqual([FIXTURE_DOCS[1]]);
    expect(run.amended).toBe(true);
    expect(run.gated).toBe(1);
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

  it("retries but never commits a fixture matrix with failed suites", async () => {
    const run = fixture({ matrixFailed: true });
    await expect(run.execute()).rejects.toThrow(/matrix has failing/i);
    expect(run.count("npm run bench:fixtures")).toBe(2);
    expect(run.amended).toBe(false);
    expect(run.uploads).toEqual([]);
  });

  it("requires a change record even if the branch checker exits zero with a skip notice", async () => {
    const run = fixture({ fragment: "::notice::Skipping change records on a release commit.\n" });
    await expect(run.execute()).rejects.toThrow(/branch change record is required/i);
    expect(run.gated).toBe(0);
    expect(run.uploads).toEqual([]);
  });

  it("does not publish after a failed non-test gate step", async () => {
    const run = fixture({ gateLog: "> @lzehrung/codegraph@3.8.0 build\nerror TS2307\n" });
    await expect(run.execute()).rejects.toThrow(/check:pr failed/);
    expect(run.gated).toBe(1);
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
    await expect(unhandled.execute()).rejects.toThrow(/check:pr failed/);
    expect(unhandled.uploads).toEqual([]);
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
    expect(run.count("npm run answers:snapshot:check")).toBe(1);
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
});
