#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { inspectDistForTests } from "../ensure-dist-for-tests-lib.mjs";
import { firstCodePath } from "../pr-paths.mjs";
import { nativeRequiredEnv, nativeRequiredSuites } from "../run-native-required-tests.mjs";
import { docsTestInputs, exampleDeclarations } from "./docs-test-inputs.mjs";
import {
  CALL_FORM_DOC,
  COVERAGE_DOC,
  FIXTURE_CHECKS,
  FIXTURE_DOCS,
  GRAPH_SNAPSHOTS,
  USAGE,
  acceptedFailure,
  classifyConflict,
  evaluateCi,
  gateFailures,
  parseMergeArgs,
  releaseWindowClear,
} from "./merge-pr-lib.mjs";
import { reportClearStale, reportLock, runCommand, withHeavyLock } from "./merge-pr-runtime.mjs";

const MAIN = "origin/main";
const VITEST = "node_modules/vitest/vitest.mjs";
const PRETTIER = "node_modules/prettier/bin/prettier.cjs";
const DOC_EXAMPLES = "docs:examples";
const DOC_EXAMPLE_CHECK = "docs:examples:check";
const DOC_EXAMPLE_MARKER = "<!-- example:";
const MATRIX_REPORT = ".vitest/fixture-matrix-report.json";
const GENERATED_PATHS = [...FIXTURE_DOCS, CALL_FORM_DOC, GRAPH_SNAPSHOTS];
const REGENERATED_CHECKS = new Set(["bench:fixtures:check", "graph:snapshot:check"]);
const HISTORY_ATTEMPTS = 3;

function output(result) {
  return `${result.stdout}${result.stderr}`.trim();
}

function commandError(command, args, result) {
  return new Error(`${command} ${args.join(" ")} failed (exit ${result.status}): ${output(result)}`);
}

function gateReason(codePath) {
  return codePath
    ? `Full gate: ${JSON.stringify(codePath)} is a code, generated documentation, or other non-docs path.`
    : "Docs-only fast path: all changed paths are prose Markdown, site/, assets/, or changes/unreleased/.";
}

function dryRunPlan(options, codePath) {
  return [
    `Dry run: ${options.branch} in ${options.worktree}; PR body ${options.body}. No fetch, writes, or GitHub calls.`,
    `${gateReason(codePath)} Based on local ${MAIN}; classify again after fetching and rebasing. Logs go under ${options.logDir}.`,
    `Fetch ${MAIN} and record the remote branch lease.`,
    options.finish
      ? `Confirm the verified head is based on ${MAIN}; skip rebase, regeneration, and check:pr.`
      : `Squash locally and rebase onto ${MAIN}; take main's copy only for generated fixture-doc conflicts.`,
    "Require a branch change record (node scripts/check-changes.mjs).",
    ...(codePath
      ? [
          `Use the shared heavy lock (${options.lock}).`,
          ...(options.finish
            ? [`Run ${FIXTURE_CHECKS.join(", ")}, then ${DOC_EXAMPLE_CHECK} when the package has it.`]
            : [
                "Format, build and regenerate the fixture matrix, call-form docs, graph snapshots and documentation examples.",
                "Run the PR gate: static checks, affected tests, fixture cleanliness and answer snapshots.",
                `Reuse the build, fixture matrix, graph snapshots and ${DOC_EXAMPLES} output only for the verified regenerated head.`,
              ]),
        ]
      : [
          "Skip the full gate and fixture regeneration. Run Prettier on changed files and run the site page tests, sync and link check.",
          "Check documentation examples and package documentation when their inputs change; take a shared slot only if they require a fresh build.",
        ]),
    "Require a clean worktree; push the verified SHA with its explicit lease.",
    "Create or update the PR with the supplied title and body; mark an existing draft ready.",
    "Wait for mergeability and nonempty CI on the exact pushed head; every check must be COMPLETED and SUCCESS or SKIPPED.",
    "Wait for release.yml to have no active runs; stop at the deadline rather than merge.",
    "Squash merge with --match-head-commit and verify MERGED. If main moved and GitHub reports conflicts, retry from rebase at most twice.",
  ].join("\n");
}

export async function mergePr(options, { signal, run = runCommand, notify = console.log }) {
  const { worktree, branch, body, title } = options;
  const ref = `refs/heads/${branch}`;
  const env = {
    ...process.env,
    LC_ALL: "C",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    GH_PROMPT_DISABLED: "1",
    GIT_TERMINAL_PROMPT: "0",
    GITHUB_BASE_REF: "main",
    GITHUB_EVENT_NAME: "",
  };
  if (options.dryRun) env.GIT_OPTIONAL_LOCKS = "0";
  let recordChild;

  function exec(command, args, extraEnv = {}, log) {
    signal.throwIfAborted();
    return run(command, args, {
      cwd: worktree,
      env: { ...env, ...extraEnv },
      signal,
      log,
      onSpawning: recordChild && (() => recordChild(undefined)),
      onSpawn: recordChild,
    });
  }
  async function checked(command, args, extraEnv) {
    const result = await exec(command, args, extraEnv);
    if (result.status !== 0) throw commandError(command, args, result);
    return result.stdout;
  }
  const git = (...args) => checked("git", args);
  const gh = (...args) => checked("gh", args);

  async function requireClean() {
    if (await git("status", "--porcelain=v1", "-z")) throw new Error("Worktree is dirty; refusing to proceed.");
  }
  async function requireWorktree() {
    if ((await git("rev-parse", "--show-prefix")).trim()) throw new Error("--worktree must name the checkout root.");
    await git("check-ref-format", ref);
    if ((await git("symbolic-ref", "--quiet", "HEAD")).trim() !== ref) {
      throw new Error(`Worktree must have ${branch} checked out.`);
    }
    await requireClean();
  }

  async function changedPaths(...flags) {
    const paths = await git("diff", "--name-only", "--no-renames", "-z", ...flags, `${MAIN}...HEAD`);
    return paths.split("\0").filter(Boolean);
  }

  if (!fs.statSync(body).isFile() || !fs.readFileSync(body, "utf8").trim())
    throw new Error(`Missing or empty PR body: ${body}`);
  if (options.dryRun) {
    await requireWorktree();
    const paths = await changedPaths();
    if (!paths.length) throw new Error("The branch has no changes to merge.");
    notify(dryRunPlan(options, firstCodePath(paths)));
    return;
  }

  let logDirectory;
  let logIndex = 0;
  async function logged(label, command, args, extraEnv) {
    const file = path.join(logDirectory, `${++logIndex}-${label.replaceAll(":", "-")}.log`);
    const result = await exec(command, args, extraEnv, file);
    notify(`${label}: exit ${result.status} (${file})`);
    return { file, status: result.status };
  }
  function logError(label, result) {
    const tail = fs.readFileSync(result.file, "utf8").trimEnd().split("\n").slice(-20).join("\n");
    return new Error(`${label} failed (exit ${result.status}; ${result.file})\n${tail}`);
  }
  async function loggedStep(label, command, args, extraEnv) {
    const result = await logged(label, command, args, extraEnv);
    if (result.status !== 0) throw logError(label, result);
  }

  function withSharedSlot(action) {
    return withHeavyLock(
      options,
      async ({ recordChild: track }) => {
        recordChild = track;
        try {
          return await action();
        } finally {
          recordChild = undefined;
        }
      },
      signal,
      notify,
    );
  }

  async function diffQuiet(...args) {
    const result = await exec("git", ["diff", "--quiet", ...args]);
    if (result.status === 0) return true;
    if (result.status === 1) return false;
    throw commandError("git", ["diff", "--quiet", ...args], result);
  }
  async function currentHead() {
    return (await git("rev-parse", "HEAD")).trim();
  }
  async function remoteLease() {
    const args = ["ls-remote", "--exit-code", "--refs", "origin", ref];
    const result = await exec("git", args);
    if (result.status === 2) return "";
    if (result.status !== 0) throw commandError("git", args, result);
    const [oid, found] = result.stdout.trim().split("\t");
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) || found !== ref)
      throw new Error(`Invalid remote lease for ${ref}.`);
    return oid;
  }

  async function rebase() {
    let result = await exec("git", ["rebase", "--no-autostash", MAIN]);
    for (let step = 0; classifyConflict(result) !== "ok"; step += 1) {
      const unmerged = (await git("diff", "--name-only", "--diff-filter=U", "-z")).split("\0").filter(Boolean);
      const mergePath = (await git("rev-parse", "--git-path", "rebase-merge")).trim();
      const applyPath = (await git("rev-parse", "--git-path", "rebase-apply")).trim();
      const rebasing =
        fs.existsSync(path.resolve(worktree, mergePath)) || fs.existsSync(path.resolve(worktree, applyPath));
      if (step >= 50 || classifyConflict(result, unmerged, rebasing) !== "generated") {
        throw new Error(
          `Manual rebase resolution required${unmerged.length ? `: ${unmerged.join(", ")}` : ""}.\n${output(result)}`,
        );
      }
      await git("restore", `--source=${MAIN}`, "--staged", "--worktree", "--", ...unmerged);
      notify(`Took ${MAIN}'s copy of ${unmerged.join(", ")}.`);
      result = await exec("git", ["rebase", "--continue"], { GIT_EDITOR: ": " });
    }
  }

  const clearMatrixReport = () => fs.rmSync(path.join(worktree, MATRIX_REPORT), { force: true });
  async function regenerate() {
    const changed = (await git("diff", "--name-only", "--diff-filter=d", "-z", MAIN, "HEAD"))
      .split("\0")
      .filter((file) => /\.(?:ts|mjs|md|json)$/.test(file));
    await loggedStep("format", "node", [PRETTIER, "--write", "--", "CHANGELOG.md", "docs", ...changed]);
    await git("restore", "--worktree", "--", COVERAGE_DOC);
    await git("add", "-u");
    const builtTree = (await git("write-tree")).trim();
    await loggedStep("build", "npm", ["run", "build"]);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      clearMatrixReport();
      const result = await logged("bench:fixtures", "npm", ["run", "bench:fixtures"]);
      if (result.status === 0) {
        const matrix = JSON.parse(fs.readFileSync(path.join(worktree, FIXTURE_DOCS[0]), "utf8"));
        const report = JSON.parse(fs.readFileSync(path.join(worktree, MATRIX_REPORT), "utf8"));
        if (
          report.success &&
          matrix.numTotalTests > 0 &&
          matrix.numFailedTests === 0 &&
          matrix.unattributed.failed === 0
        )
          break;
        if (attempt === 1) throw new Error(`Fixture matrix has failing or missing tests (${result.file}).`);
      } else if (attempt === 1) {
        throw logError("bench:fixtures", result);
      }
    }
    await git("add", "-A", "--", ...FIXTURE_DOCS);
    await loggedStep("call-forms", "node", [VITEST, "run", "tests/call-form-matrix.report.test.ts", "--maxWorkers=1"], {
      UPDATE_CALL_FORM_REPORT: "1",
    });
    await git("add", "-A", "--", CALL_FORM_DOC);
    await loggedStep("graph:snapshot", "npm", ["run", "graph:snapshot"]);
    await git("add", "-A", "--", GRAPH_SNAPSHOTS);
    await git("restore", "--worktree", "--", COVERAGE_DOC);

    // The generators may change their outputs, but not the formatted inputs used by the build.
    if (!(await diffQuiet(builtTree, "--", ".", ...GENERATED_PATHS.map((file) => `:(exclude)${file}`)))) {
      throw new Error("Build inputs changed during regeneration.");
    }
    // Example blocks sit inside hand-written pages, so they are written after the input check and staged as tracked edits.
    if (hasPackageScript(DOC_EXAMPLES)) {
      await loggedStep(DOC_EXAMPLES, "npm", ["run", DOC_EXAMPLES]);
      await git("add", "-u");
    }
    const generatedTree = (await git("write-tree")).trim();
    if (!(await diffQuiet("--cached", "HEAD"))) await git("commit", "--quiet", "--amend", "--no-edit");
    const head = await currentHead();
    if ((await git("rev-parse", `${head}^{tree}`)).trim() !== generatedTree) {
      throw new Error("Committed tree differs from the regenerated output.");
    }
    await requireClean();
    return head;
  }

  function hasPackageScript(name) {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(worktree, "package.json"), "utf8"));
    return Boolean(scripts?.[name]);
  }

  async function canReuseRegeneration(head) {
    if (!head || head !== (await currentHead())) return false;
    await requireClean();
    return true;
  }

  async function configureCargo() {
    const nativeUnchanged = await diffQuiet(`${MAIN}...HEAD`, "--", "packages/codegraph-native");
    const cargoKey = nativeUnchanged ? "shared" : createHash("sha256").update(fs.realpathSync(worktree)).digest("hex");
    env.CARGO_TARGET_DIR = path.join(options.cargoDir, cargoKey);
    env.CARGO_BUILD_JOBS = "4";
  }

  async function checkHead(head) {
    await requireClean();
    if (head !== (await currentHead())) throw new Error("The checked head changed during verification.");
  }

  async function formatDocs(present, finish) {
    if (!present.length) return;
    await loggedStep("format", "node", [
      PRETTIER,
      finish ? "--check" : "--write",
      "--ignore-unknown",
      "--",
      ...present,
    ]);
    if (finish) return;
    await git("add", "-u", "--", ...present.map((file) => `:(literal)${file}`));
    if (!(await diffQuiet("--cached", "HEAD"))) {
      const formattedTree = (await git("write-tree")).trim();
      await git("commit", "--quiet", "--amend", "--no-edit");
      if ((await git("rev-parse", "HEAD^{tree}")).trim() !== formattedTree)
        throw new Error("Committed tree differs from the formatted documentation.");
    }
  }

  async function hasCheckedExamples(paths, present) {
    const markdown = paths.filter((file) => file.endsWith(".md"));
    if (!markdown.length) return false;
    if (!hasPackageScript(DOC_EXAMPLE_CHECK)) return false;
    for (const file of present) {
      if (file.endsWith(".md") && fs.readFileSync(path.join(worktree, file), "utf8").includes(DOC_EXAMPLE_MARKER)) {
        return true;
      }
    }
    // Removing the last marker must not make the generated-example check disappear.
    return !(await diffQuiet(
      "-G",
      DOC_EXAMPLE_MARKER,
      `${MAIN}...HEAD`,
      "--",
      ...markdown.map((file) => `:(literal)${file}`),
    ));
  }

  async function docsGate(paths, finish) {
    const present = await changedPaths("--diff-filter=d");
    await formatDocs(present, finish);
    const head = await currentHead();
    await checkHead(head);
    const changed = new Set(paths);
    const suites = Object.entries(docsTestInputs).filter(([, inputs]) => inputs.some((file) => changed.has(file)));
    const generatedExamples = await hasCheckedExamples(paths, present);
    if (suites.length || generatedExamples) {
      const minMtimeMs = Number((await git("show", "-s", "--format=%ct", head)).trim()) * 1000;
      const extraEntries = Object.values(exampleDeclarations).flat();
      if (inspectDistForTests(worktree, { minMtimeMs, extraEntries }).needsBuild) {
        await withSharedSlot(async () => {
          await checkHead(head);
          await configureCargo();
          await loggedStep("build", "npm", ["run", "build"]);
        });
      }
      for (const [suite] of suites) await loggedStep("docs-test", "node", [VITEST, "run", suite, "--maxWorkers=1"]);
      if (generatedExamples) await loggedStep(DOC_EXAMPLE_CHECK, "npm", ["run", DOC_EXAMPLE_CHECK]);
    }
    const astroEnv = { ASTRO_TELEMETRY_DISABLED: "1" };
    await loggedStep("site:test", "npm", ["--prefix", "site", "test"], astroEnv);
    await loggedStep("site:build", "npm", ["--prefix", "site", "run", "build"], astroEnv);
    return head;
  }

  async function fixtureChecks(generatedHead) {
    for (const name of FIXTURE_CHECKS) {
      if (REGENERATED_CHECKS.has(name) && (await canReuseRegeneration(generatedHead))) continue;
      if (name === "bench:fixtures:check") clearMatrixReport();
      let result = await logged(name, "npm", ["run", name]);
      if (result.status !== 0 && name === "bench:fixtures:check") {
        clearMatrixReport();
        result = await logged(name, "npm", ["run", name]);
      }
      if (result.status !== 0) throw logError(name, result);
    }
    if (hasPackageScript(DOC_EXAMPLE_CHECK) && !(await canReuseRegeneration(generatedHead))) {
      await loggedStep(DOC_EXAMPLE_CHECK, "npm", ["run", DOC_EXAMPLE_CHECK]);
    }
    await git("restore", "--worktree", "--", COVERAGE_DOC);
  }

  async function gate(generatedHead) {
    await loggedStep("check:static", "npm", ["run", "check:static"]);
    if (!(await canReuseRegeneration(generatedHead))) await loggedStep("build", "npm", ["run", "build"]);
    // The merge waits for CI, which runs every suite, so a change that selects all of them is not run twice.
    const result = await logged("test:affected", "npm", ["run", "test:affected", "--", "--skip-full"]);
    await git("restore", "--worktree", "--", COVERAGE_DOC);
    if (result.status !== 0) {
      const failures = gateFailures(fs.readFileSync(result.file, "utf8"), worktree);
      if (!failures) throw logError("test:affected", result);
      for (const [file, problems] of failures) {
        if (acceptedFailure(file, problems, options.accepted)) {
          notify(`Accepted environment failure: ${file} (${problems.map(({ test }) => test).join(", ")})`);
        } else {
          await loggedStep(
            "isolated-test",
            "node",
            [VITEST, "run", file, "--maxWorkers=2"],
            nativeRequiredSuites.includes(file) ? nativeRequiredEnv : {},
          );
        }
      }
    }
    await fixtureChecks(generatedHead);
  }

  async function findOrUpdatePr(number) {
    const existing = number
      ? [JSON.parse(await gh("pr", "view", String(number), "--json", "number,isDraft"))]
      : JSON.parse(
          await gh(
            "pr",
            "list",
            "--state",
            "open",
            "--base",
            "main",
            "--head",
            branch,
            "--json",
            "number,isDraft,isCrossRepository",
          ),
        ).filter((entry) => !entry.isCrossRepository);
    if (existing.length > 1) throw new Error(`More than one open PR for ${branch}.`);
    const details = ["--title", title, "--body-file", body];
    if (existing.length) {
      const pr = existing[0];
      await gh("pr", "edit", String(pr.number), ...details);
      if (pr.isDraft) await gh("pr", "ready", String(pr.number));
      return pr.number;
    }
    const url = (await gh("pr", "create", "--base", "main", "--head", branch, ...details)).trim();
    const pr = Number(url.match(/\/pull\/([1-9]\d*)\/?$/)?.[1]);
    if (!Number.isSafeInteger(pr)) throw new Error(`Could not determine PR number from ${url}.`);
    return pr;
  }

  async function waitForMerge(pr, head) {
    const ciDeadline = Date.now() + options.ciWait;
    let releaseDeadline;
    let previous;
    for (;;) {
      const state = JSON.parse(
        await gh("pr", "view", String(pr), "--json", "headRefOid,mergeable,statusCheckRollup,state,baseRefName"),
      );
      if (state.state !== "OPEN" || state.baseRefName !== "main")
        throw new Error(`PR #${pr} is no longer open against main.`);
      const ci = evaluateCi(state, head);
      const current = ci !== "different head";
      if (current && state.mergeable === "CONFLICTING") return false;
      if (ci === "failed checks") {
        const failures = state.statusCheckRollup.filter(
          ({ conclusion }) => conclusion !== "SUCCESS" && conclusion !== "SKIPPED",
        );
        throw new Error(`PR #${pr} failed CI at ${head}: ${JSON.stringify(failures)}.`);
      }
      let status = ci;
      let deadline = ciDeadline;
      if (ci === "ready" && state.mergeable !== "MERGEABLE") status = "checking mergeability";
      if (ci === "ready" && state.mergeable === "MERGEABLE") {
        const statuses = (
          await gh(
            "api",
            "--paginate",
            "repos/{owner}/{repo}/actions/workflows/release.yml/runs?per_page=100",
            "--jq",
            ".workflow_runs[].status",
          )
        )
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        if (releaseWindowClear(statuses)) return true;
        releaseDeadline ??= Date.now() + options.releaseWait;
        status = "waiting for the running release workflow";
        deadline = releaseDeadline;
      }
      if (status !== previous) notify(`PR #${pr}: ${status}.`);
      previous = status;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`PR #${pr} not merged: ${status} (timed out).`);
      await delay(Math.min(options.poll, remaining), undefined, { signal });
    }
  }

  async function publish(pr, head) {
    if (!(await waitForMerge(pr, head))) return false;
    const args = ["pr", "merge", String(pr), "--squash", "--match-head-commit", head, "--subject", `${title} (#${pr})`];
    const merge = await exec("gh", args);
    const deadline = Date.now() + Math.min(options.ciWait, 30_000);
    for (;;) {
      const prState = JSON.parse(
        await gh("pr", "view", String(pr), "--json", "state,headRefOid,mergeCommit,mergeable"),
      );
      if (prState.state === "MERGED" && prState.headRefOid === head) {
        notify(`PR #${pr} MERGED: ${prState.mergeCommit?.oid ?? "merge commit not reported"}.`);
        return true;
      }
      if (
        prState.headRefOid === head &&
        prState.state === "OPEN" &&
        (prState.mergeable === "CONFLICTING" || (merge.status !== 0 && /\bmerge conflicts\b/i.test(output(merge))))
      )
        return false;
      if (merge.status !== 0) throw commandError("gh", args, merge);
      const remaining = deadline - Date.now();
      if (remaining <= 0 || prState.state !== "OPEN" || prState.headRefOid !== head) {
        throw new Error(`PR #${pr} not verified MERGED for ${head} (state: ${prState.state}).`);
      }
      await delay(Math.min(options.poll, remaining, 5000), undefined, { signal });
    }
  }

  let lease;
  let number;
  let pushed;
  for (let attempt = 0; attempt < HISTORY_ATTEMPTS; attempt += 1) {
    const finish = options.finish && !attempt;
    await requireWorktree();
    await git("fetch", "--quiet", "origin", `+refs/heads/main:refs/remotes/${MAIN}`);
    lease ??= await remoteLease();
    const before = await currentHead();
    if (pushed && before !== pushed) throw new Error("The local head changed after push; refusing to rebase it.");
    const base = (await git("merge-base", "HEAD", MAIN)).trim();
    if (finish) {
      if (base !== (await git("rev-parse", MAIN)).trim())
        throw new Error("--finish needs a checked head based on current origin/main; run without --finish.");
    } else {
      if (!attempt) {
        if (await diffQuiet(base, "HEAD")) throw new Error("The branch has no changes to merge.");
        await git("reset", "--quiet", "--soft", base);
        await git("commit", "--quiet", "-m", title);
      } else {
        notify(`PR #${number} conflicts with main; rebasing again (attempt ${attempt}).`);
      }
      await rebase();
    }
    const rebasedHead = await currentHead();
    if (pushed && pushed === rebasedHead)
      throw new Error("Rebase did not move the conflicting head; refusing to push it again.");
    const paths = await changedPaths();
    if (!paths.length) throw new Error("The branch has no changes to merge.");
    const codePath = firstCodePath(paths);
    notify(gateReason(codePath));
    await checkHead(rebasedHead);
    const changes = await checked("node", ["scripts/check-changes.mjs"]);
    if (!/^Branch change record: /m.test(changes))
      throw new Error(`A branch change record is required.\n${changes.trim()}`);
    if (!logDirectory) {
      fs.mkdirSync(options.logDir, { recursive: true });
      logDirectory = fs.mkdtempSync(path.join(options.logDir, "merge-"));
    }

    let head;
    if (codePath) {
      head = await withSharedSlot(async () => {
        await checkHead(rebasedHead);
        await configureCargo();
        const generatedHead = finish ? undefined : await regenerate();
        if (finish) await fixtureChecks();
        else await gate(generatedHead);
        return generatedHead ?? rebasedHead;
      });
    } else {
      head = await docsGate(paths, finish);
    }
    await checkHead(head);

    await git("push", "--quiet", "--no-follow-tags", `--force-with-lease=${ref}:${lease}`, "origin", `${head}:${ref}`);
    await git("branch", `--set-upstream-to=origin/${branch}`, "--", branch);
    lease = pushed = head;
    number = await findOrUpdatePr(number);
    notify(`PR #${number}: pushed ${head}.`);
    if (await publish(number, head)) return;
  }
  throw new Error(`PR #${number} still conflicts with main; stopped without merging.`);
}

async function main() {
  const options = parseMergeArgs(process.argv.slice(2));
  if (options.mode === "help") {
    console.log(USAGE);
    return;
  }
  if (options.mode === "who-holds") {
    process.exitCode = reportLock(options.lock);
    return;
  }
  if (options.mode === "clear-stale") {
    process.exitCode = reportClearStale(options.lock);
    return;
  }
  const interrupt = new AbortController();
  const sigint = () => {
    process.exitCode = 130;
    interrupt.abort(new Error("Interrupted (SIGINT)."));
  };
  const sigterm = () => {
    process.exitCode = 143;
    interrupt.abort(new Error("Interrupted (SIGTERM)."));
  };
  process.on("SIGINT", sigint);
  process.on("SIGTERM", sigterm);
  try {
    await mergePr(options, { signal: interrupt.signal });
  } finally {
    process.off("SIGINT", sigint);
    process.off("SIGTERM", sigterm);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode ||= 1;
  });
}
