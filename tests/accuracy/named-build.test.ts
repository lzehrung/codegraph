import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { encodeAnswers, FORMAT_VERSION } from "../../scripts/accuracy/shared/answers.mjs";
import { packText } from "../../scripts/accuracy/shared/files.mjs";
import { textDigest } from "../../scripts/accuracy/shared/projects.mjs";
import { createChecker } from "../../scripts/accuracy/shared/sealed.mjs";
import { nativeSources, requireEngineReport, writeDistReceipt } from "../../scripts/conform/engine-evidence.mjs";
import { createTempRootRegistry } from "../helpers/filesystem.js";

const roots = createTempRootRegistry();
const RELEASE = "1.2.3";
const { argv } = process;

afterEach(() => {
  process.argv = argv;
});

/** A build that says its name. Only one of its inner files differs from the other builds, as between two releases. */
async function createBuild(root: string, name: string): Promise<string> {
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "@lzehrung/codegraph", version: RELEASE, type: "module" }),
    "package-lock.json": "{}",
    "tsconfig.json": "{}",
    "src/index.ts": "",
    "scripts/bundle-cli.mjs": "",
    "scripts/bundle-cli-lib.mjs": "",
    "scripts/generate-cache-epochs.mjs": "",
    "scripts/cache-epochs-lib.mjs": "",
    "packages/codegraph-native/Cargo.lock": "",
    "packages/codegraph-native/Cargo.toml": "",
    "packages/codegraph-native/build.rs": "",
    "packages/codegraph-native/src/lib.rs": "",
    "dist/index.js": 'export * from "./name.js";\nexport const isNativeTreeSitterAvailable = () => true;\n',
    "dist/name.js": `export const buildName = ${JSON.stringify(name)};\n`,
    "dist/languages.js": "",
    "dist/languages/families.js": "",
    "dist/indexer/parsed-cache.js": "",
    "dist/agent/rename-preview.js": "",
    "dist/analysis-summary.js": "",
    "dist/engine/choice.js": 'export const engineChoice = () => ({ trials: new Set(["trial"]) });\n',
  };
  const write = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  };
  for (const [file, text] of Object.entries(files)) await write(file, text);
  const addon = JSON.stringify({ digest: nativeSources(root), layout: 1 });
  await write("dist/engine/selection.js", `export const loadedEngineAddon = () => (${addon});\n`);
  writeDistReceipt(root);
  return path.join(root, "dist");
}

/** Scores one real project, and tells which build was asked here and which one the container has to have. */
async function scored(dist: string, ...options: string[]) {
  const root = await roots.create("cg-named-build-answers");
  const text = encodeAnswers({ files: [], sites: [], declarations: [], tools: {} });
  await fs.writeFile(path.join(root, "real.json.gz"), packText(text));
  const sets = [{ id: "real", inputSha256: "input", file: "real.json.gz", answerSha256: textDigest(text) }];
  const manifest = { version: FORMAT_VERSION, judgeSha256: "judge", tools: { judge: "1" }, sets };
  await fs.writeFile(path.join(root, "manifest.json"), JSON.stringify(manifest));
  const asked: string[] = [];
  const checker = createChecker({
    ...{ language: "Test", folder: "test", judge: "Test", tool: "judge", release: RELEASE, answers: root, extra: [] },
    projects: async () => [{ id: "real", commit: "abc" }],
    projectInput: () => ({ files: {} }),
    inputSha: () => "input",
    judgeSha: () => "judge",
    runJudge: async () => ({ result: [] }),
    async scoreRelease(input: string) {
      const request = JSON.parse(await fs.readFile(path.join(input, "request.json"), "utf8")) as {
        expectedDist: string;
      };
      asked.push(`container ${request.expectedDist}`);
      return [];
    },
    async planViews(engine: { buildName: string }) {
      asked.push(engine.buildName);
      return [];
    },
    finishViews: async () => [],
    verify: () => [],
  });
  process.argv = ["node", "score.mjs", dist, "-", path.join(root, "report.json"), "--answers", root, ...options];
  await checker.score();
  return asked;
}

it("asks the build that is named about a real project", async () => {
  const root = await roots.create("cg-named-build");
  const builds = await Promise.all(["one", "two"].map((name) => createBuild(path.join(root, name), name)));
  expect(await scored(builds[0]!)).toEqual(["one"]);
  expect(await scored(builds[1]!)).toEqual(["two"]);
  // A checkout has the name and the version of the release that it follows.
  await expect(scored(builds[0]!, "--released", RELEASE)).rejects.toThrow("Leave out --released");
});

it("lets the container answer only for the release that is named", async () => {
  const root = await roots.create("cg-named-release");
  const install = (name: string) => createBuild(path.join(root, name, "node_modules/@lzehrung/codegraph"), name);
  const [one, two] = await Promise.all([install("one"), install("two")]);
  const [first] = await scored(one, "--released", RELEASE);
  const [second] = await scored(two, "--released", RELEASE);
  expect(first).toMatch(/^container [0-9a-f]{64}$/);
  expect(second).not.toBe(first);
  expect(await scored(one, "--released", RELEASE)).toEqual([first]);
});

it("accepts a language on trial only from a build that has it on trial", () => {
  const addon = { digest: "d", layout: 1, onlyInRust: [] };
  const report = { engine: { addon, families: { swift: { engine: "rust", files: 1 } } } };
  expect(() => requireEngineReport(report, { ...addon, trials: ["swift"] }, "rust", "here")).not.toThrow();
  expect(() => requireEngineReport(report, { ...addon, trials: [] }, "rust", "here")).toThrow("answered by rust");
});
