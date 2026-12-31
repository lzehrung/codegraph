import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runGit } from "./helpers/git.js";
import { CHANGELOG_SECTIONS, isReleaseCommitSubject } from "../scripts/changelog-fragments-lib.mjs";

type PackageManifest = {
  scripts?: Record<string, string>;
};

const packageManifest = JSON.parse(fs.readFileSync("package.json", "utf8")) as PackageManifest;

const releaseWorkflow = fs.readFileSync(".github/workflows/release.yml", "utf8");
const standaloneWorkflow = fs.readFileSync(".github/workflows/standalone-release.yml", "utf8");
const onDemandWorkflow = fs.readFileSync(".github/workflows/on-demand-ci.yml", "utf8");

function jobBlock(workflow: string, jobName: string): string {
  const marker = `  ${jobName}:\n`;
  const start = workflow.indexOf(marker);
  if (start < 0) throw new Error(`Missing workflow job ${jobName}`);
  const remaining = workflow.slice(start + marker.length);
  const nextJob = /^ {2}[a-z0-9-]+:\s*$/m.exec(remaining);
  return workflow.slice(start, nextJob ? start + marker.length + nextJob.index : undefined);
}

function stepBlock(job: string, stepName: string): string {
  const marker = `      - name: ${stepName}\n`;
  const start = job.indexOf(marker);
  if (start < 0) throw new Error(`Missing workflow step ${stepName}`);
  const next = job.indexOf("\n      - ", start + marker.length);
  return job.slice(start, next < 0 ? undefined : next);
}

function compositeStep(action: string, stepName: string): string {
  const marker = `    - name: ${stepName}\n`;
  const start = action.indexOf(marker);
  if (start < 0) throw new Error(`Missing composite step ${stepName}`);
  const next = action.indexOf("\n    - ", start + marker.length);
  return action.slice(start, next < 0 ? undefined : next);
}

function actionInputBlocks(action: string): string[] {
  const match = /\ninputs:\n([\s\S]*?)\nruns:/u.exec(`\n${action}`);
  if (!match) throw new Error("Missing composite action inputs");
  const blocks: string[] = [];
  let current: string[] = [];
  for (const line of match[1].split("\n")) {
    if (/^ {2}[a-z0-9-]+:\s*$/u.test(line)) {
      if (current.length > 0) blocks.push(current.join("\n"));
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) blocks.push(current.join("\n"));
  if (blocks.length === 0) throw new Error("Composite action declared no inputs");
  return blocks;
}

function artifactInput(step: string, name: "name" | "path"): string {
  const value = new RegExp(`^ {10}${name}: (.+)$`, "m").exec(step)?.[1];
  if (!value) throw new Error(`Missing artifact input ${name}`);
  return value;
}

function stepRun(step: string): string {
  const match = / {8}run: ([>|]-?)\n([\s\S]*)/.exec(step);
  if (!match) throw new Error("Missing workflow run block");
  return match[2]
    .split("\n")
    .map((line) => line.replace(/^ {10}/, ""))
    .join(match[1].startsWith(">") ? " " : "\n")
    .trim();
}

function workflowBash(): string | undefined {
  let candidates: string[];
  if (process.platform === "win32") {
    const git = spawnSync("git", ["--exec-path"], { encoding: "utf8", windowsHide: true });
    if (git.status !== 0) return undefined;
    const gitRoot = path.resolve(git.stdout.trim(), "../../..");
    candidates = [path.join(gitRoot, "bin", "bash.exe"), path.join(gitRoot, "usr", "bin", "bash.exe")];
  } else {
    candidates = ["/bin/bash", "/usr/bin/bash"];
  }
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const probe = spawnSync(candidate, ["--noprofile", "--norc", "-c", 'test -n "$BASH_VERSION"'], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (probe.status === 0) return candidate;
  }
  return undefined;
}

describe("certified release workflows", () => {
  it("runs source checks once and fetches the history needed by the change record and path identity checks", () => {
    const gate = jobBlock(onDemandWorkflow, "static");
    const scripts = packageManifest.scripts ?? {};
    const staticChecks = [
      "npm run language-checks:check",
      "npm run path-identity:check",
      "npm run security:production",
      "npm run changes:check",
      "npm run typecheck",
      "npm run lint",
      "npm run format:check",
    ];
    expect(scripts["check:static"]?.split(" && ")).toEqual(staticChecks);
    expect(stepBlock(gate, "Check source")).toContain("run: npm run check:static");
    expect(stepBlock(gate, "Checkout")).toMatch(/^ {10}fetch-depth: 0$/m);
    expect(gate.indexOf("- name: Checkout")).toBeLessThan(gate.indexOf("- name: Check source"));
    const testLanes = onDemandWorkflow.replace(gate, "");
    for (const check of staticChecks) expect(testLanes).not.toContain(check);
  });

  it("skips only docs inputs and counts both rename sides, pushes, and manual runs", (context) => {
    const bash = workflowBash();
    if (!bash) return context.skip("Requires POSIX Bash.");
    const job = jobBlock(onDemandWorkflow, "paths");
    const script = stepRun(stepBlock(job, "Check affected paths"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-ci-paths-"));
    const output = path.join(root, "output");
    const detects = (event: string) => {
      fs.writeFileSync(output, "");
      const run = spawnSync(bash, ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script], {
        cwd: root,
        env: { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: output },
        encoding: "utf8",
        windowsHide: true,
      });
      expect(run.status, run.stderr).toBe(0);
      return Object.fromEntries(
        fs
          .readFileSync(output, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("=")),
      );
    };
    try {
      fs.mkdirSync(path.join(root, "scripts"));
      fs.copyFileSync("scripts/pr-paths.mjs", path.join(root, "scripts/pr-paths.mjs"));
      runGit(root, ["init", "-q"]);
      fs.writeFileSync(path.join(root, "source.ts"), "export {};\n");
      runGit(root, ["add", "source.ts"]);
      runGit(root, ["commit", "-qm", "Base"]);
      for (const name of [
        "README.md",
        "docs/a guide/nested.md",
        "changes/unreleased/entry.md",
        "site/site.ts",
        "assets/logo.svg",
      ]) {
        const file = path.join(root, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "\n");
        runGit(root, ["add", name]);
      }
      runGit(root, ["commit", "-qm", "Docs"]);
      expect(detects("pull_request")).toEqual({ code: "false", installed: "false" });
      expect(detects("push")).toEqual({ code: "true", installed: "true" });
      expect(detects("workflow_dispatch")).toEqual({ code: "true", installed: "true" });

      runGit(root, ["mv", "source.ts", "docs/source.md"]);
      runGit(root, ["commit", "-qm", "Move code to docs"]);
      expect(detects("pull_request")).toEqual({ code: "true", installed: "false" });

      for (const name of [
        "docs/benchmarks/fixture-snapshot.previous.md",
        "docs/benchmarks/scenarios.json",
        "docs/benchmarks/README.md",
        "docs/coverage/native.md",
        "changes/archive/old.txt",
        "tests/samples/fixture.md",
        "codegraph-skill/codegraph/SKILL.md",
      ]) {
        const file = path.join(root, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "# Changed\n");
        runGit(root, ["add", name]);
        runGit(root, ["commit", "-qm", name]);
        expect(detects("pull_request"), name).toEqual({ code: "true", installed: "false" });
      }
      for (const name of [
        "package-lock.json",
        "packages/codegraph-core/package.json",
        "packages/codegraph-native/index.js",
        "src/native/binding-loader.ts",
        "scripts/stage-native-package.mjs",
      ]) {
        const file = path.join(root, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "\n");
        runGit(root, ["add", name]);
        runGit(root, ["commit", "-qm", name]);
        expect(detects("pull_request"), name).toEqual({ code: "true", installed: "true" });
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves source notes and validates the transferred release changelog before staging", (context) => {
    const bash = workflowBash();
    if (!bash)
      return context.skip("Requires POSIX Bash; on Windows use Bash from the Git installation, not the WSL launcher.");
    const plan = jobBlock(releaseWorkflow, "plan-release");
    const publish = jobBlock(releaseWorkflow, "publish-certified");
    const prepare = stepRun(stepBlock(plan, "Prepare release changelog"));
    const upload = stepBlock(plan, "Upload prepared release changelog");
    const download = stepBlock(publish, "Download prepared release changelog");
    const stage = stepRun(stepBlock(publish, "Stage validated release changelog"));
    const stageScript = /<<'NODE'\n([\s\S]*)\nNODE$/.exec(stage)?.[1];
    if (!stageScript) throw new Error("Missing changelog staging script");

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-release-workflow-"));
    const planRoot = path.join(root, "plan");
    const publishRoot = path.join(root, "publish");
    const source = [
      "# Changelog",
      "",
      "## [Unreleased]",
      "",
      "## [2.3.20] - 2026-09-04",
      "",
      "- Earlier fix.",
      "",
      "[Unreleased]: https://github.com/lzehrung/codegraph/compare/v2.3.20...HEAD",
      "[2.3.20]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.20",
      "",
    ].join("\n");
    try {
      for (const cwd of [planRoot, publishRoot]) {
        fs.mkdirSync(path.join(cwd, "scripts"), { recursive: true });
        for (const file of [
          "prepare-release-changelog.mjs",
          "release-lib.mjs",
          "changelog-fragments-lib.mjs",
          "native-targets-lib.mjs",
        ]) {
          fs.copyFileSync(path.join("scripts", file), path.join(cwd, "scripts", file));
        }
        fs.writeFileSync(path.join(cwd, "package.json"), '{"type":"module","version":"2.3.20"}\n');
        fs.writeFileSync(path.join(cwd, "CHANGELOG.md"), source);
        fs.mkdirSync(path.join(cwd, "changes", "unreleased"), { recursive: true });
        fs.writeFileSync(path.join(cwd, "changes", "unreleased", "repair.md"), "---\nsection: Fixed\n---\n\nRepair.\n");
        fs.writeFileSync(
          path.join(cwd, "changes", "unreleased", "faster.md"),
          "---\nsection: Changed\n---\n\nFaster indexes.\n",
        );
        fs.writeFileSync(path.join(cwd, ".gitignore"), "temp/\n");
        fs.writeFileSync(path.join(cwd, "package-lock.json"), "{}\n");
        for (const name of ["codegraph-core", "codegraph-native"]) {
          fs.mkdirSync(path.join(cwd, "packages", name), { recursive: true });
          fs.writeFileSync(path.join(cwd, "packages", name, "package.json"), '{"version":"2.3.20"}\n');
        }
      }
      runGit(publishRoot, ["init", "-q"]);
      runGit(publishRoot, ["config", "core.autocrlf", "false"]);
      runGit(publishRoot, ["add", "."]);
      runGit(publishRoot, ["commit", "-qm", "Source release notes"]);
      const [, ...prepareArgs] = prepare.replace("${{ inputs.release_type }}", "patch").split(/\s+/);
      const prepared = spawnSync(process.execPath, prepareArgs, {
        cwd: planRoot,
        encoding: "utf8",
        windowsHide: true,
      });
      expect(prepared.status, `${prepared.stdout}\n${prepared.stderr}`).toBe(0);
      expect(fs.readFileSync(path.join(planRoot, "CHANGELOG.md"), "utf8")).toBe(source);
      expect(fs.readdirSync(path.join(planRoot, "changes", "unreleased")).sort()).toEqual(["faster.md", "repair.md"]);

      // Transfer the uploaded file using the workflow's declared artifact name and paths.
      const uploadedPath = path.join(planRoot, artifactInput(upload, "path"));
      const artifactRoot = path.join(root, "artifacts", artifactInput(upload, "name"));
      fs.mkdirSync(artifactRoot, { recursive: true });
      fs.copyFileSync(uploadedPath, path.join(artifactRoot, path.basename(uploadedPath)));
      fs.cpSync(
        path.join(root, "artifacts", artifactInput(download, "name")),
        path.join(publishRoot, artifactInput(download, "path")),
        { recursive: true },
      );
      const artifact = fs.readFileSync(uploadedPath, "utf8");
      expect(artifact).toContain("## [Unreleased]\n\n## [2.3.21] - ");
      expect(artifact).toContain("### Changed\n\n- Faster indexes.\n\n### Fixed\n\n- Repair.");
      expect(artifact).toContain("## [2.3.20] - 2026-09-04\n\n- Earlier fix.");

      const stageArtifact = (version: string) =>
        spawnSync(process.execPath, ["--input-type=module", "-e", stageScript], {
          cwd: publishRoot,
          env: { ...process.env, ROOT_VERSION: version },
          encoding: "utf8",
          windowsHide: true,
        });
      const rejected = stageArtifact("2.3.22");
      expect(rejected.status).not.toBe(0);
      expect(fs.readFileSync(path.join(publishRoot, "CHANGELOG.md"), "utf8")).toBe(source);
      expect(fs.readdirSync(path.join(publishRoot, "changes", "unreleased")).length).toBe(2);
      const staged = stageArtifact("2.3.21");
      expect(staged.status, `${staged.stdout}\n${staged.stderr}`).toBe(0);
      expect(fs.readFileSync(path.join(publishRoot, "CHANGELOG.md"), "utf8")).toBe(artifact);
      expect(fs.readdirSync(path.join(publishRoot, "changes", "unreleased"))).toEqual([]);
      const commitStep = stepRun(stepBlock(publish, "Create release version commit and tags"));
      const commandStart = commitStep.indexOf("\ngit add ");
      const commandEnd = commitStep.indexOf("\nnode --input-type=module", commandStart + 1);
      expect(commandStart).toBeGreaterThanOrEqual(0);
      expect(commandEnd).toBeGreaterThan(commandStart);
      const committed = spawnSync(bash, ["-e", "-c", commitStep.slice(commandStart + 1, commandEnd)], {
        cwd: publishRoot,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Tests",
          GIT_AUTHOR_EMAIL: "tests@example.com",
          GIT_COMMITTER_NAME: "Tests",
          GIT_COMMITTER_EMAIL: "tests@example.com",
          ROOT_VERSION: "2.3.21",
          NATIVE_VERSION: "2.3.21",
        },
        encoding: "utf8",
        windowsHide: true,
      });
      expect(committed.status, `${committed.stdout}\n${committed.stderr}`).toBe(0);
      expect(runGit(publishRoot, ["status", "--porcelain"])).toBe("");
      expect(runGit(publishRoot, ["diff-tree", "--no-commit-id", "--name-status", "-r", "HEAD"])).toBe(
        "M\tCHANGELOG.md\nD\tchanges/unreleased/faster.md\nD\tchanges/unreleased/repair.md",
      );
      expect(runGit(publishRoot, ["ls-tree", "-r", "--name-only", "HEAD", "--", "changes/unreleased/"])).toBe("");
      expect(isReleaseCommitSubject(runGit(publishRoot, ["log", "-1", "--format=%s"]))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("publishes every prepared fragment entry in the GitHub release notes", (context) => {
    const bash = workflowBash();
    if (!bash)
      return context.skip("Requires POSIX Bash; on Windows use Bash from the Git installation, not the WSL launcher.");
    const plan = jobBlock(releaseWorkflow, "plan-release");
    const publish = jobBlock(releaseWorkflow, "publish-certified");
    const prepare = stepRun(stepBlock(plan, "Prepare release changelog"));
    const releaseStep = stepRun(stepBlock(publish, "Create GitHub Release from certified assets"));

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-release-notes-"));
    try {
      fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
      for (const file of [
        "prepare-release-changelog.mjs",
        "release-lib.mjs",
        "changelog-fragments-lib.mjs",
        "native-targets-lib.mjs",
      ]) {
        fs.copyFileSync(path.join("scripts", file), path.join(root, "scripts", file));
      }
      fs.writeFileSync(path.join(root, "package.json"), '{"type":"module","version":"2.3.20"}\n');
      fs.writeFileSync(
        path.join(root, "CHANGELOG.md"),
        [
          "# Changelog",
          "",
          "## [Unreleased]",
          "",
          "## [2.3.20] - 2026-09-04",
          "",
          "- Earlier fix.",
          "",
          "[Unreleased]: https://github.com/lzehrung/codegraph/compare/v2.3.20...HEAD",
          "[2.3.20]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.20",
          "",
        ].join("\n"),
      );
      fs.mkdirSync(path.join(root, "changes", "unreleased"), { recursive: true });
      for (const section of CHANGELOG_SECTIONS) {
        fs.writeFileSync(
          path.join(root, "changes", "unreleased", `${section.toLowerCase()}-entry.md`),
          `---\nsection: ${section}\n---\n\n${section} entry.\n`,
        );
      }
      for (const name of ["codegraph-core", "codegraph-native"]) {
        fs.mkdirSync(path.join(root, "packages", name), { recursive: true });
        fs.writeFileSync(path.join(root, "packages", name, "package.json"), '{"version":"2.3.20"}\n');
      }

      // The plan job prepares the changelog artifact, and the release job reads it at the same path.
      const [, ...prepareArgs] = prepare.replace("${{ inputs.release_type }}", "patch").split(/\s+/);
      const prepared = spawnSync(process.execPath, prepareArgs, { cwd: root, encoding: "utf8", windowsHide: true });
      expect(prepared.status, `${prepared.stdout}\n${prepared.stderr}`).toBe(0);

      // Stand in for the GitHub CLI: keep its arguments and a copy of the notes file that it reads.
      const fakeGh = [
        "gh() {",
        '  printf "%s\\n" "$@" > gh-arguments.txt',
        '  while [ "$#" -gt 0 ]; do',
        '    if [ "$1" = "--notes-file" ]; then cp "$2" published-notes.md; fi',
        "    shift",
        "  done",
        "}",
      ].join("\n");
      const published = spawnSync(bash, ["-e", "-c", `${fakeGh}\n${releaseStep}`], {
        cwd: root,
        env: { ...process.env, GH_TOKEN: "unused", ROOT_VERSION: "2.3.21", NATIVE_VERSION: "2.3.21" },
        encoding: "utf8",
        windowsHide: true,
      });
      expect(published.status, `${published.stdout}\n${published.stderr}`).toBe(0);
      const ghArguments = fs.readFileSync(path.join(root, "gh-arguments.txt"), "utf8").split("\n");
      expect(ghArguments.slice(0, 3)).toEqual(["release", "create", "v2.3.21"]);

      const entries = CHANGELOG_SECTIONS.map((section) => `### ${section}\n\n- ${section} entry.`).join("\n\n");
      const changelog = fs.readFileSync(path.join(root, "temp", "release-changelog", "CHANGELOG.md"), "utf8");
      expect(changelog).toContain(`\n\n${entries}\n\n## [2.3.20] - 2026-09-04`);
      const notes = fs.readFileSync(path.join(root, "published-notes.md"), "utf8");
      expect(notes.startsWith(`${entries}\n\n---\n\nPublished certified packages:\n\n`)).toBe(true);
      expect(notes).toContain("- `@lzehrung/codegraph@2.3.21`");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("finishes package certification and publication before standalone previews", () => {
    const assemble = jobBlock(releaseWorkflow, "assemble-release-candidates");
    const publish = jobBlock(releaseWorkflow, "publish-certified");
    const buildNative = jobBlock(releaseWorkflow, "build-native-artifacts");
    const security = jobBlock(releaseWorkflow, "security-production");
    const smoke = jobBlock(releaseWorkflow, "package-smoke");
    const packageFunnel = jobBlock(releaseWorkflow, "package-funnel");
    const report = jobBlock(releaseWorkflow, "certification-report");
    expect(releaseWorkflow).toContain("id-token: write");
    expect(releaseWorkflow).toContain("bootstrap_public_npm:");
    expect(releaseWorkflow).toContain("default: false");
    expect(releaseWorkflow).not.toContain("registry-auth-preflight:");
    expect(releaseWorkflow).not.toContain("PACKAGE_PUBLISH_TOKEN");
    expect(releaseWorkflow).not.toContain("npm.pkg.github.com");
    expect(buildNative).not.toContain("registry-auth-preflight");
    expect(publish).toContain("environment: npm-prod");
    expect(publish).toContain("registry-url: https://registry.npmjs.org");
    expect(publish).toContain("Verify trusted-publishing runtime");
    expect(publish).toContain("11.5.1 minimum for trusted publishing");
    expect(publish).toContain("Require bootstrap token when requested");
    expect(publish).toContain("BOOTSTRAP_PUBLIC_NPM: ${{ inputs.bootstrap_public_npm }}");
    expect(publish).toContain(
      "NPM_BOOTSTRAP_TOKEN: ${{ inputs.bootstrap_public_npm && secrets.NPM_BOOTSTRAP_TOKEN || '' }}",
    );
    expect(publish).toContain('if [ "$BOOTSTRAP_PUBLIC_NPM" = "true" ]; then');
    expect(publish).toContain('export NODE_AUTH_TOKEN="$NPM_BOOTSTRAP_TOKEN"');
    expect(publish).not.toContain("NODE_AUTH_TOKEN:");
    expect(assemble).toContain("- build-native-artifacts");
    expect(security).toContain("- plan-release");
    expect(security).not.toContain("- assemble-release-candidates");
    expect(jobBlock(releaseWorkflow, "fixture-hermeticity")).toContain("- plan-release");
    expect(jobBlock(releaseWorkflow, "fixture-hermeticity")).not.toContain("- assemble-release-candidates");
    expect(smoke).toContain("- security-production");
    expect(packageFunnel).toContain("- assemble-release-candidates");
    expect(report).toContain("- package-smoke");
    expect(report).toContain("- package-funnel");
    expect(report).toContain("- tests-release");
    expect(report).toContain("- fixture-hermeticity");
    expect(publish).toContain("- certification-report");
    expect(smoke).toContain("cache: npm");
    expect(packageFunnel).toContain("cache: npm");
    expect(smoke).toContain('--install-dir "${{ runner.temp }}/codegraph-package-smoke"');
    expect(releaseWorkflow).not.toContain("build-standalone-archives");
    expect(releaseWorkflow).not.toContain("standalone-funnel");
    expect(releaseWorkflow).not.toContain("standalone-release-assets");
  });

  it("retries transient GitHub artifact transfers without blocking source gates on native builds", () => {
    const buildNative = jobBlock(releaseWorkflow, "build-native-artifacts");
    const uploadAction = fs.readFileSync(".github/actions/upload-artifact-retry/action.yml", "utf8");
    const downloadAction = fs.readFileSync(".github/actions/download-artifact-retry/action.yml", "utf8");
    const changelog = fs.readFileSync("CHANGELOG.md", "utf8");
    const uploadAttempt1 = compositeStep(uploadAction, "Upload artifact (attempt 1)");
    const uploadAttempt2 = compositeStep(uploadAction, "Upload artifact (attempt 2)");
    const uploadAttempt3 = compositeStep(uploadAction, "Upload artifact (attempt 3)");
    const named1 = compositeStep(downloadAction, "Download named artifact (attempt 1)");
    const pattern1 = compositeStep(downloadAction, "Download matching artifacts (attempt 1)");
    const named2 = compositeStep(downloadAction, "Download named artifact (attempt 2)");
    const pattern2 = compositeStep(downloadAction, "Download matching artifacts (attempt 2)");
    const named3 = compositeStep(downloadAction, "Download named artifact (attempt 3)");
    const pattern3 = compositeStep(downloadAction, "Download matching artifacts (attempt 3)");
    const standaloneRetryJobs = [
      "download-release-candidates",
      "build-standalone-archives",
      "smoke-standalone-archives",
      "standalone-funnel",
      "assemble-standalone-release-assets",
      "publish-standalone-assets",
    ];

    expect(buildNative).toContain("timeout-minutes: 30");
    expect(buildNative).toContain("fail-fast: false");
    expect(uploadAction).toContain("uses: actions/upload-artifact@v7");
    expect(uploadAction).toContain("overwrite:");
    expect(uploadAction).toContain("sleep 20");
    expect(uploadAction.split("uses: actions/upload-artifact@v7")).toHaveLength(4);
    expect(downloadAction).toContain("uses: actions/download-artifact@v8");
    expect(downloadAction.split("uses: actions/download-artifact@v8")).toHaveLength(7);
    for (const block of [...actionInputBlocks(uploadAction), ...actionInputBlocks(downloadAction)]) {
      expect(block).toMatch(/^ {2}[a-z0-9-]+:\n {4}description: \S+/u);
    }
    expect(uploadAttempt1).toContain("if: ${{ !cancelled() }}");
    expect(uploadAttempt1).toContain("continue-on-error: true");
    expect(uploadAttempt1).toContain("overwrite: ${{ inputs.overwrite }}");
    expect(compositeStep(uploadAction, "Wait before artifact upload retry")).toContain(
      "if: ${{ !cancelled() && steps.attempt1.outcome == 'failure' }}",
    );
    expect(uploadAttempt2).toContain("if: ${{ !cancelled() && steps.attempt1.outcome == 'failure' }}");
    expect(uploadAttempt2).toContain("continue-on-error: true");
    expect(uploadAttempt2).toContain("overwrite: ${{ inputs.overwrite }}");
    expect(compositeStep(uploadAction, "Wait before final artifact upload retry")).toContain(
      "if: ${{ !cancelled() && steps.attempt2.outcome == 'failure' }}",
    );
    expect(uploadAttempt3).toContain("if: ${{ !cancelled() && steps.attempt2.outcome == 'failure' }}");
    expect(uploadAttempt3).toContain("overwrite: ${{ inputs.overwrite }}");
    expect(uploadAttempt3).not.toContain("continue-on-error:");
    expect(named1).toContain("if: ${{ !cancelled() && inputs.name != '' }}");
    expect(named1).toContain("continue-on-error: true");
    expect(named1).not.toContain("pattern:");
    expect(pattern1).toContain("if: ${{ !cancelled() && inputs.name == '' }}");
    expect(pattern1).toContain("continue-on-error: true");
    expect(pattern1).toContain("merge-multiple:");
    expect(compositeStep(downloadAction, "Wait before artifact download retry")).toContain(
      "if: ${{ !cancelled() && (steps.named1.outcome == 'failure' || steps.pattern1.outcome == 'failure') }}",
    );
    expect(named2).toContain("if: ${{ !cancelled() && steps.named1.outcome == 'failure' }}");
    expect(named2).toContain("continue-on-error: true");
    expect(pattern2).toContain("if: ${{ !cancelled() && steps.pattern1.outcome == 'failure' }}");
    expect(pattern2).toContain("continue-on-error: true");
    expect(compositeStep(downloadAction, "Wait before final artifact download retry")).toContain(
      "if: ${{ !cancelled() && (steps.named2.outcome == 'failure' || steps.pattern2.outcome == 'failure') }}",
    );
    expect(named3).toContain("if: ${{ !cancelled() && steps.named2.outcome == 'failure' }}");
    expect(named3).not.toContain("continue-on-error:");
    expect(pattern3).toContain("if: ${{ !cancelled() && steps.pattern2.outcome == 'failure' }}");
    expect(pattern3).not.toContain("continue-on-error:");
    expect(jobBlock(releaseWorkflow, "security-production")).toContain("if: always()");
    expect(jobBlock(releaseWorkflow, "assemble-release-candidates")).toContain("name: release-candidates");
    expect(jobBlock(standaloneWorkflow, "download-release-candidates")).toContain(
      "name: standalone-release-candidates",
    );
    expect(jobBlock(standaloneWorkflow, "download-release-candidates")).not.toMatch(/^ {10}name: release-candidates$/m);
    expect(jobBlock(standaloneWorkflow, "build-standalone-archives")).toContain("name: standalone-release-candidates");
    expect(jobBlock(standaloneWorkflow, "assemble-standalone-release-assets")).toContain(
      "name: standalone-release-candidates",
    );
    expect(releaseWorkflow).not.toContain("uses: actions/upload-artifact@");
    expect(releaseWorkflow).not.toContain("uses: actions/download-artifact@");
    expect(standaloneWorkflow).not.toContain("uses: actions/upload-artifact@");
    expect(standaloneWorkflow).not.toContain("uses: actions/download-artifact@");
    expect(releaseWorkflow).toContain("uses: ./.github/actions/upload-artifact-retry");
    expect(releaseWorkflow).toContain("uses: ./.github/actions/download-artifact-retry");
    expect(standaloneWorkflow).not.toContain("uses: ./.github/actions/upload-artifact-retry");
    expect(standaloneWorkflow).not.toContain("uses: ./.github/actions/download-artifact-retry");
    for (const jobName of standaloneRetryJobs) {
      const job = jobBlock(standaloneWorkflow, jobName);
      expect(job, jobName).toContain("Checkout workflow helpers");
      expect(job, jobName).toContain("ref: ${{ github.workflow_sha }}");
      expect(job, jobName).toContain("path: .github-helpers");
      expect(job, jobName).toContain("sparse-checkout: .github/actions");
      expect(job, jobName).toContain("uses: ./.github-helpers/.github/actions/");
    }
    expect(jobBlock(standaloneWorkflow, "publish-standalone-assets")).not.toContain(
      "needs.plan-standalone.outputs.source_revision",
    );
    expect(changelog).toContain("## [Unreleased]");
    expect(changelog).toContain("Re-run failed jobs");
    expect(changelog).toContain("fail-fast: false");
  });

  it("keeps assembly checks non-redundant with dedicated certification jobs", () => {
    const assemble = jobBlock(releaseWorkflow, "assemble-release-candidates");
    const releaseTests = jobBlock(releaseWorkflow, "tests-release");
    const security = jobBlock(releaseWorkflow, "security-production");
    const fixtures = jobBlock(releaseWorkflow, "fixture-hermeticity");
    const download = jobBlock(standaloneWorkflow, "download-release-candidates");

    expect(assemble).toContain("Run release source checks");
    expect(assemble).toContain("npm run typecheck");
    expect(assemble).toContain("npm run lint");
    expect(assemble).toContain("npm run format:check");
    expect(assemble).not.toContain("npm run check");
    expect(assemble.match(/^\s+run:\s+npm run build\s*$/gm) ?? []).toHaveLength(1);
    expect(assemble).not.toMatch(/\bnpm run build:[^\s]+/);
    for (const duplicateCommand of [
      "npm test",
      "npm run test:",
      "npm run security:production",
      "npm run fixtures:check-clean",
      "run-release-tests.mjs",
      "check-production-audit.mjs",
      "check-fixture-cleanliness.mjs",
    ]) {
      expect(assemble).not.toContain(duplicateCommand);
    }
    expect(releaseTests).toContain("run-release-tests.mjs");
    expect(security).toContain("check-production-audit.mjs");
    expect(fixtures).toContain("check-fixture-cleanliness.mjs");
    expect(download).toContain("EXPECTED_ROOT_VERSION");
    expect(download).toContain("EXPECTED_NATIVE_VERSION");
    expect(download).toContain("manifest.rootVersion");
    expect(download).toContain("manifest.nativeVersion");
  });

  it("uses one Linux build for sharded coverage and snapshots", () => {
    const build = jobBlock(onDemandWorkflow, "build-linux");
    const shards = jobBlock(onDemandWorkflow, "coverage-shard");
    const merge = jobBlock(onDemandWorkflow, "build-and-test");
    const checks = jobBlock(onDemandWorkflow, "linux-checks");
    const otherEngine = jobBlock(onDemandWorkflow, "typescript-engine");
    expect(build).toContain("needs: paths");
    expect(build).toContain("if: needs.paths.outputs.code == 'true'");
    expect(build).toContain("run: npm run test:native:rust");
    expect(build).not.toContain("run: npm run test:native\n");
    const upload = stepBlock(build, "Upload Linux build");
    expect(upload).toContain("name: linux-build");
    expect(upload).toContain("packages/codegraph-native/index.linux-x64-gnu.node");
    // Without its receipt no suite accepts the build.
    expect(upload).toContain("include-hidden-files: true");
    for (const consumer of [shards, checks, otherEngine]) {
      expect(consumer).toContain("needs: build-linux");
      expect(stepBlock(consumer, "Download Linux build")).toContain("name: linux-build");
      expect(consumer).not.toContain("run: npm run build");
    }
    expect(shards).toContain("shard: [1, 2, 3, 4, 5, 6]");
    expect(shards).toContain("--shard=${{ matrix.shard }}/6");
    expect(shards).toContain('CODEGRAPH_NATIVE_REQUIRED: "1"');
    expect(stepBlock(shards, "Run coverage shard")).toContain(
      "VITEST_MAX_WORKERS: ${{ inputs.coverage_workers || '2' }}",
    );
    // A failed shard or a failed run with the TypeScript engine must fail build-and-test, not skip it.
    expect(merge).toContain("needs: [paths, coverage-shard, typescript-engine]");
    expect(merge).toContain("if: ${{ !cancelled() && needs.paths.outputs.code == 'true' }}");
    expect(stepBlock(merge, "Merge coverage and enforce thresholds")).toContain(
      'if [[ "$SHARDS_RESULT" != success || "$ENGINE_RESULT" != success ]]; then',
    );
    expect(merge).toContain("npm run test:coverage:merge");
    expect(merge).toContain("npm run bench:fixtures:check -- --report .vitest/coverage-merged.json");
    for (const check of [
      "tests/bench-harness.test.ts",
      "npm run fixtures:check-clean",
      "npm run graph:snapshot:check",
      "npm run answers:snapshot:check",
      "npm run bench:native:smoke",
    ]) {
      expect(checks).toContain(check);
    }
  });

  it("keeps Windows regressions on PRs and pushes and adds macOS only for manual runs", () => {
    const source = jobBlock(onDemandWorkflow, "build-and-test-source");
    const build = jobBlock(onDemandWorkflow, "build-windows");
    const nativeTests = jobBlock(onDemandWorkflow, "windows-native-tests");
    const checks = jobBlock(onDemandWorkflow, "windows-checks");
    const aggregate = jobBlock(onDemandWorkflow, "build-and-test-windows");
    const teardown = jobBlock(onDemandWorkflow, "windows-node24-cli-teardown");
    expect(source).toContain("if: github.event_name == 'workflow_dispatch'");
    expect(source).toContain("runs-on: macos-latest");
    expect(source).toContain("tests/answer-snapshot.test.ts");
    expect(source).toContain("npm run test:native");
    for (const lane of [build, teardown]) {
      expect(lane).toContain("needs: paths");
      expect(lane).toContain("if: needs.paths.outputs.code == 'true'");
    }
    expect(teardown).toContain("run: npm run answers:snapshot:check");

    // One Windows build feeds both test jobs, as build-linux feeds the Linux consumers.
    expect(build).toContain("runs-on: windows-latest");
    expect(stepBlock(build, "Upload Windows build")).toContain("name: windows-build");
    expect(stepBlock(build, "Upload Windows build")).toContain("packages/codegraph-native/index.win32-x64-msvc.node");
    expect(build.indexOf("name: Upload Windows build")).toBeGreaterThan(build.indexOf("run: npm run build"));
    expect(build.indexOf("name: Upload Windows build")).toBeGreaterThan(
      build.indexOf("name: Check x86-64 native CPU baseline"),
    );
    // Rust tests need the Rust target directory, so they stay with the build.
    expect(build).toContain("run: npm run test:native:rust");
    for (const consumer of [nativeTests, checks]) {
      expect(consumer).toContain("needs: build-windows");
      expect(consumer).toContain("runs-on: windows-latest");
      expect(stepBlock(consumer, "Download Windows build")).toContain("name: windows-build");
      expect(consumer).not.toContain("run: npm run build");
      expect(consumer).not.toContain("rust-toolchain");
    }

    // Every Windows step that ran in the single job still runs in some Windows job.
    const windowsJobs = [build, nativeTests, checks];
    for (const step of [
      "npm run test:native:rust",
      "npm run test:native:required",
      "npm run answers:snapshot:check",
      "npm run bench:native:smoke -- --json",
      "npm run test:integration",
      "tests/cache-invalidation.test.ts",
      "tests/path-normalization.test.ts",
      "tests/node-modules-and-paths.test.ts",
      "tests/confined-file.test.ts",
      "tests/atomic-file.test.ts",
      "tests/cache-modes.test.ts",
      "tests/disk-cache-sqlite.test.ts",
      "tests/disk-cache-concurrency.test.ts",
      "tests/subst-drive-root.test.ts",
      "npm run fixtures:check-clean",
    ]) {
      expect(
        windowsJobs.some((job) => job.includes(step)),
        step,
      ).toBe(true);
    }
    expect(nativeTests).toContain("run: npm run test:native:required");
    expect(checks).toContain("run: npm run fixtures:check-clean");
    expect(checks.indexOf("run: npm run fixtures:check-clean")).toBeGreaterThan(
      checks.indexOf("run: npm run test:integration"),
    );

    // A failed or skipped part must fail the build-and-test-windows check, not skip it.
    expect(aggregate).toContain("needs: [paths, build-windows, windows-native-tests, windows-checks]");
    expect(aggregate).toContain("if: ${{ !cancelled() && needs.paths.outputs.code == 'true' }}");
    const require = stepBlock(aggregate, "Require every Windows part");
    for (const result of [
      "BUILD_RESULT: ${{ needs.build-windows.result }}",
      "NATIVE_RESULT: ${{ needs.windows-native-tests.result }}",
      "CHECKS_RESULT: ${{ needs.windows-checks.result }}",
    ]) {
      expect(require).toContain(result);
    }
    expect(require).toContain("!= success");
    expect(require).toContain('exit "$status"');

    expect(teardown).toContain("node-version: 24.10.0");
    expect(teardown).toContain("tests/cli-process-teardown.test.ts tests/windows-process-drain.test.ts");
  });

  it("chains the reusable standalone workflow after certified publication", () => {
    const standalone = jobBlock(releaseWorkflow, "standalone-release");

    expect(standalone).toContain("- plan-release");
    expect(standalone).toContain("- publish-certified");
    expect(standalone).toContain("uses: ./.github/workflows/standalone-release.yml");
    expect(standalone).toContain("release_tag: v${{ needs.plan-release.outputs.root_version }}");
    expect(standaloneWorkflow).toContain("workflow_call:");
  });

  it("publishes only certified package assets before standalone enrichment", () => {
    const publish = jobBlock(releaseWorkflow, "publish-certified");
    const preflightIndex = publish.indexOf("Require passing certification envelope before registry writes");
    const publishIndex = publish.indexOf("Publish only certified tarballs");
    const releaseIndex = publish.indexOf("Create GitHub Release from certified assets");

    expect(releaseWorkflow.split("assemble-release-candidates.mjs")).toHaveLength(2);
    expect(releaseWorkflow).not.toContain("npm pack");
    expect(publish).toContain("publish-release-candidates.mjs");
    expect(publish).toContain("registry-url: https://registry.npmjs.org");
    expect(publish).toContain("environment: npm-prod");
    expect(publish).not.toContain("PACKAGE_PUBLISH_TOKEN");
    expect(publish).toContain('export NODE_AUTH_TOKEN="$NPM_BOOTSTRAP_TOKEN"');
    expect(publish).not.toContain("NODE_AUTH_TOKEN:");
    expect(publish).not.toContain("CODEGRAPH_PACKAGES_TOKEN_B64");
    expect(publish).not.toContain("base64 --decode");
    expect(publish).toContain("temp/release-candidates/packages/*.tgz");
    expect(publish).toContain("temp/release-candidates/SHA256SUMS");
    expect(publish).toContain("release-candidate-manifest.json");
    expect(publish).toContain("Standalone preview assets are built, smoked, and attached by the final release job.");
    expect(publish).toContain("extractChangelogSection(changelog, process.env.ROOT_VERSION)");
    expect(preflightIndex).toBeGreaterThan(-1);
    expect(publishIndex).toBeGreaterThan(preflightIndex);
    expect(releaseIndex).toBeGreaterThan(publishIndex);
  });

  it("generates and validates the committed lock with the minimum supported Node runtime", () => {
    const publish = jobBlock(releaseWorkflow, "publish-certified");
    const packagePublishIndex = publish.indexOf("Publish only certified tarballs");
    const lockRuntimeIndex = publish.indexOf("Setup Node for lockfile compatibility");
    const releaseCommitIndex = publish.indexOf("Create release version commit and tags");

    expect(lockRuntimeIndex).toBeGreaterThan(packagePublishIndex);
    expect(lockRuntimeIndex).toBeLessThan(releaseCommitIndex);
    expect(publish).toContain("node-version: 22.16.0");
    expect(publish).toContain("npx --yes npm@10.9.2 install --package-lock-only --ignore-scripts");
    expect(publish).toContain("npx --yes npm@10.9.2 ci --ignore-scripts --dry-run");
    expect(publish).toContain("git add package.json package-lock.json");
    expect(publish).not.toContain("\n          npm install --package-lock-only --ignore-scripts");
  });

  it("certifies planned package identities and records every release manifest", () => {
    const tests = jobBlock(releaseWorkflow, "tests-release");
    const publish = jobBlock(releaseWorkflow, "publish-certified");

    expect(tests).toContain("Prepare planned package manifests");
    expect(tests).toContain("restoreCorePackageManifest");
    expect(tests).toContain("restoreNativePackageManifest");
    expect(tests).toContain("restoreRootPackageManifest");
    expect(tests.indexOf("Prepare planned package manifests")).toBeGreaterThan(
      tests.indexOf("npm ci --ignore-scripts"),
    );
    expect(tests.indexOf("Prepare planned package manifests")).toBeLessThan(tests.indexOf("npm run build"));
    expect(publish).toContain("packages/codegraph-core/package.json");
    expect(publish).toContain('["@lzehrung/codegraph-core", process.env.ROOT_VERSION]');
    expect(publish).toContain("@lzehrung/codegraph-core@$ROOT_VERSION");
  });

  it("builds both musl targets through Zig instead of host glibc tools", () => {
    const build = jobBlock(releaseWorkflow, "build-native-artifacts");

    expect(build).toContain("- os: ubuntu-latest\n            rust-target: aarch64-unknown-linux-musl");
    expect(build).toContain("uses: mlugg/setup-zig@v2");
    expect(build).toContain("version: 0.15.2");
    expect(build).toContain("uses: taiki-e/install-action@v2");
    expect(build).toContain("tool: cargo-zigbuild");
    expect(build).toContain("Build native musl target with Zig");
    expect(build).toContain("${{ matrix.rust-target }} -x");
    expect(build).toContain("Reject glibc-linked musl artifacts");
    expect(build).toContain("readelf -d");
    expect(build).toContain("libgcc_s\\.so|libc\\.so\\.6|ld-linux");
    expect(build).not.toContain("musl-tools");
    expect(build).not.toContain("libgcc-s1");
    expect(build).not.toContain("LIBRARY_PATH=");
    expect(build).not.toContain("RUSTFLAGS=");
  });

  it("supports reusable and manual standalone assembly for an existing release", () => {
    const plan = jobBlock(standaloneWorkflow, "plan-standalone");
    const download = jobBlock(standaloneWorkflow, "download-release-candidates");
    const build = jobBlock(standaloneWorkflow, "build-standalone-archives");
    const smoke = jobBlock(standaloneWorkflow, "smoke-standalone-archives");
    const funnel = jobBlock(standaloneWorkflow, "standalone-funnel");
    const assets = jobBlock(standaloneWorkflow, "assemble-standalone-release-assets");
    const publish = jobBlock(standaloneWorkflow, "publish-standalone-assets");

    expect(standaloneWorkflow).toContain("workflow_call:");
    expect(standaloneWorkflow).toContain("workflow_dispatch:");
    expect(standaloneWorkflow).toContain("release_tag:");
    expect(standaloneWorkflow).toContain('["rev-parse", "HEAD^"]');
    expect(plan).toContain("fetch-depth: 2");
    expect(download).toContain('gh release download "$RELEASE_TAG"');
    expect(download).toContain("release-candidate-manifest.json");
    expect(download).toContain("{ verifyFiles: true }");
    expect(download).not.toContain('--pattern "SHA256SUMS"');
    expect(download).toContain('fs.writeFileSync("temp/release-candidates/SHA256SUMS"');
    expect(build).toContain("- download-release-candidates");
    expect(build).toContain("npm run build:standalone --");
    expect(build).toContain('"${{ steps.packages.outputs.root }}"');
    expect(build).toContain('"${{ steps.packages.outputs.core }}"');
    expect(build).toContain('"${{ steps.packages.outputs.native }}"');
    expect(build).toContain('"${{ steps.packages.outputs.nativeTarget }}"');
    expect(build).not.toContain('"ls", "--omit=dev"');
    expect(smoke).toContain("- build-standalone-archives");
    expect(smoke).toContain("installStandaloneBundle");
    expect(funnel).toContain("- build-standalone-archives");
    expect(funnel).toContain("ref: ${{ github.workflow_sha }}");
    expect(funnel).toContain("Run published POSIX bootstrap");
    expect(funnel).toContain("Run published PowerShell bootstrap");
    expect(funnel).toContain("--channel standalone");
    expect(assets).toContain("- smoke-standalone-archives");
    expect(assets).toContain("- standalone-funnel");
    expect(assets).toContain("sha256sum codegraph-* install.sh install.ps1");
    expect(publish).toContain('--repo "$GITHUB_REPOSITORY"');
    expect(publish).toContain("- assemble-standalone-release-assets");
    expect(publish).toContain('gh release upload "$RELEASE_TAG"');
    expect(publish).toContain("--clobber");
  });

  it("retains runtime package funnels and the structural Windows ARM64 exception", () => {
    const smoke = jobBlock(releaseWorkflow, "package-smoke");
    const funnel = jobBlock(releaseWorkflow, "package-funnel");
    const runtimeTargets = [
      { alpine: false, nativeTarget: "win32-x64-msvc", target: "win32-x64" },
      { alpine: false, nativeTarget: "linux-x64-gnu", target: "linux-x64" },
      { alpine: false, nativeTarget: "linux-arm64-gnu", target: "linux-arm64" },
      { alpine: true, nativeTarget: "linux-x64-musl", target: "linux-x64" },
      { alpine: true, nativeTarget: "linux-arm64-musl", target: "linux-arm64" },
      { alpine: false, nativeTarget: "darwin-x64", target: "darwin-x64" },
      { alpine: false, nativeTarget: "darwin-arm64", target: "darwin-arm64" },
    ];

    for (const runtime of runtimeTargets) {
      expect(smoke).toMatch(new RegExp(`target: ${runtime.nativeTarget}\\n\\s+mode: runtime`));
      expect(funnel).toMatch(
        new RegExp(
          `target: ${runtime.target}\\n\\s+native-target: ${runtime.nativeTarget}\\n\\s+alpine: ${runtime.alpine}`,
        ),
      );
    }
    expect(smoke).toMatch(/target: win32-arm64-msvc\n\s+mode: structural/);
    expect(funnel).not.toContain("win32-arm64");
  });

  it("starts every release runner image before planning the release", () => {
    const gate = jobBlock(releaseWorkflow, "runner-images");
    const gateLabels = new Set([...gate.matchAll(/^ {10}- ([a-z0-9.-]+)$/gm)].map((match) => match[1]));
    const usedLabels = new Set(
      [releaseWorkflow, standaloneWorkflow].flatMap((workflow) =>
        [...workflow.matchAll(/^\s+(?:- )?(?:os|runs-on): ([a-z0-9.-]+)$/gm)].map((match) => match[1]),
      ),
    );

    expect([...gateLabels].sort()).toEqual([...usedLabels].sort());
    expect(usedLabels).toContain("macos-15");
    expect(gate).toContain("runs-on: ${{ matrix.os }}");
    expect(gate).toContain("fail-fast: false");
    expect(jobBlock(releaseWorkflow, "plan-release")).toMatch(/needs:\n {6}- runner-images\n/);
    const help = jobBlock(releaseWorkflow, "runner-images-help");
    expect(help).toContain("if: ${{ always() && needs.runner-images.result != 'success' }}");
    expect(help).toContain("::error title=Runner image unavailable::");
  });
});
