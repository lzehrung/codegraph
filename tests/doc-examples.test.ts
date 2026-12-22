import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { fenceExample, normalizeExample, updateExampleBlocks } from "../scripts/docs/doc-examples-lib.mjs";
import { createExamplePrivacyGuard } from "../scripts/docs/doc-examples-privacy.mjs";
import { copyCommittedFixture, runExampleNode } from "../scripts/docs/doc-examples-runtime.mjs";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";

const roots = createTempRootRegistry();
afterEach(() => {
  vi.unstubAllEnvs();
  return roots.cleanup();
});

const start = (id: string) => `<!-- example:${id}:start -->`;
const end = (id: string) => `<!-- example:${id}:end -->`;
const block = (id: string, text: string) => `${start(id)}\n\n\`\`\`text\n${text}\n\`\`\`\n\n${end(id)}`;
const entries = (...pairs: [string, string][]) => new Map(pairs.map(([id, text]) => [id, fenceExample("text", text)]));

it("names only changed bodies and leaves the input's prose, comments, fences, and CRLF intact", () => {
  const prose = `# Guide\n\n\`\`\`markdown\n${start("literal")}\n\`\`\`\n\n<!-- unrelated -->\n\n`;
  const markdown = `${prose}${block("keep", "unchanged")}\n\n${block("replace", "old")}\n`.replaceAll("\n", "\r\n");
  const examples = entries(["keep", "unchanged"], ["replace", "new"]);
  const updated = updateExampleBlocks(markdown, examples);
  expect(updated.stale).toEqual(["replace"]);
  expect(updated.text).toBe(markdown.replace("\r\nold\r\n", "\r\nnew\r\n"));
  expect(updateExampleBlocks(updated.text, examples)).toEqual({ text: updated.text, stale: [] });
});

it("uses a fence long enough to show Markdown output with its own fences and marker text", () => {
  const markdown = `${start("nested-output")}\n${end("nested-output")}\n`;
  const code = `\`\`\`text\n${end("nested-output")}\n\`\`\``;
  const examples = entries(["nested-output", code]);
  const { text } = updateExampleBlocks(markdown, examples);
  expect(text).toBe(`${start("nested-output")}\n\n\`\`\`\`text\n${code}\n\`\`\`\`\n\n${end("nested-output")}\n`);
  expect(updateExampleBlocks(text, examples).stale).toEqual([]);
});

it.each([
  [start("one"), /Missing example:one:end/],
  [end("one"), /Unmatched example:one:end/],
  [`${start("one")}\n${end("two")}`, /Unmatched example:two:end/],
  [`${start("one")}\n${start("two")}`, /Nested example:two:start/],
  [`${block("one", "1")}\n${block("one", "2")}`, /Duplicate example:one:start/],
  [`${block("one", "1")}\n${block("other", "2")}`, /Unknown example:other/],
  ["No markers", /Missing markers for example:one/],
] as const)("rejects a malformed marker layout: %s", (markdown, message) => {
  expect(() => updateExampleBlocks(markdown, entries(["one", "1"]))).toThrow(message);
});

it("normalizes Windows and JSON paths without hiding coordinates, neighbor paths, or evidence counts", () => {
  const text = [
    String.raw`At C:\src repo\app\main.ts:12:4 (not C:\src repository\other.ts)`,
    JSON.stringify({ report: "D:\\temp\\run-M9p\\case\\report.json", wallMs: 123, hits: 3, columns: [1, 2] }),
    `2026-12-22T05:05:41.120Z; 2026-12-24; elapsed 1.42s and 47 ms; ${"b".repeat(40)} ${"c".repeat(64)}`,
    `NEEDS ACCEPTANCE work:source-read:${"d".repeat(16)}; counts 1->2; ordinary identifier abcdefabcdefabcd`,
  ].join("\r\n");
  expect(normalizeExample(text, { projectRoot: "C:\\src repo", tempRoot: "D:\\temp\\run-M9p" })).toBe(
    [
      String.raw`At app/main.ts:12:4 (not C:\src repository\other.ts)`,
      '{"report":"<tmp>/case/report.json","wallMs":"<time>","hits":3,"columns":[1,2]}',
      "<date>; <date>; elapsed <time>s and <time> ms; <hash> <hash>",
      "NEEDS ACCEPTANCE work:source-read:<hash>; counts 1->2; ordinary identifier abcdefabcdefabcd",
    ].join("\n"),
  );
});

it("makes the same Linux and Windows example independent of its scratch directory", () => {
  const linux = normalizeExample("/repo/fixture/main.ts:2:9 -> /tmp/examples-A14/out.json\n", {
    projectRoot: "/repo/fixture",
    tempRoot: "/tmp/examples-A14",
  });
  const windows = normalizeExample("F:\\repo\\fixture\\main.ts:2:9 -> D:\\tmp\\examples-Z23\\out.json\r\n", {
    projectRoot: "F:\\repo\\fixture",
    tempRoot: "D:\\tmp\\examples-Z23",
  });
  expect(linux).toBe("main.ts:2:9 -> <tmp>/out.json");
  expect(windows).toBe(linux);
});

const validate = createExamplePrivacyGuard({
  username: "ExampleOperator",
  hostname: "ExampleMachine.example.test",
  homeDirectories: [String.raw`D:\Private Areas\Profile`, "/home/private-profile"],
  env: {
    EXAMPLE_PRIVATE: "unpublished value",
    EXAMPLE_MULTILINE: "private first line\r\nprivate second line",
    EXAMPLE_SHORT: "seven77",
    NODE_ENV: "production",
  },
});

it.each([
  ["OS username", "@EXAMPLEOPERATOR", "user"],
  ["hostname", "https://EXAMPLEMACHINE.example.test/docs", "https://example.com/docs"],
  ["hostname", "EXAMPLEMACHINE", "example-machine"],
  ["home directory", String.raw`"d:\\PRIVATE AREAS\\profile\\guide.md"`, "/example/base"],
  ["home directory", "D:/private areas/proFile/guide.md", "<tmp>/guide.md"],
  ["home directory", "/HOME/PRIVATE-PROFILE", "/checkouts/base"],
  ["absolute path", String.raw`C:\private\notes.md`, "src/a.ts:3:5"],
  ["absolute path", "c:/private/notes.md", "tests/fixtures/notes.md"],
  ["absolute path", String.raw`\\server\share\notes.md`, String.raw`tests\fixtures\notes.md`],
  ["absolute path", String.raw`\\example\share\notes.md`, "/example/base"],
  ["absolute path", "//server/share/notes.md", "/corpora/pinned"],
  ["absolute path", String.raw`\\?\C:\private\notes.md`, "https://example.com/path"],
  ["absolute path", "/private/notes.md", "https://example.com/private/notes.md"],
  ["absolute path", "/private/", String.raw`const matcher = /private\/notes/iu;`],
  ["absolute path", "/private/i", "const matcher = /literal/i;"],
  ["absolute path", "/+private/notes.md", "https://[::1]/+private/notes.md"],
  ["absolute path", "/private/notes.md", "Link `/notes\\.md/g`"],
  ["absolute path", "file:///private/notes.md", "https://example.com/?view=notes"],
  ["absolute path", "https://example.com/?path=/private/notes.md", "https://example.com/?path=src/a.ts"],
  ["absolute path", "/example/../private/notes.md", "/example/base"],
  ["absolute path", "/example-private/notes.md", "/example/base"],
  ["absolute path", "<tmp>/../private", "<tmp>/out.json"],
  ["inherited environment value", "unpublished value", "production"],
  ["inherited environment value", "private first line\nprivate second line", "seven77"],
  ["inherited environment value", String.raw`private first line\r\nprivate second line`, "ordinary value"],
  ["email address", "author@example.test", "@example/package"],
  ["token", "ghp_example00000000000", "git status"],
  ["token", "github_pat_example00000000000", "https://github.com/example/project"],
  ["token", "npm_example00000000000", "npm run docs:examples"],
  ["token", "sk-example00000000000", "task-example"],
  ["token", "AKIA0000000000000000", "access key"],
  ["token", "Bearer fake.example.value", "Bearer"],
])("rejects %s in a marked block without echoing the value (%#)", (kind, privateText, allowed) => {
  const publicBlock = block("one", allowed);
  const examples = entries(["one", allowed]);
  const options = { validateExisting: validate };
  expect(updateExampleBlocks(publicBlock, examples, options)).toEqual({ text: publicBlock, stale: [] });
  expect(() => updateExampleBlocks(block("one", `${allowed}\n${privateText}`), examples, options)).toThrow(
    new Error(`example:one: private output (${kind}).`),
  );
});

it("checks a stale marked example without scanning surrounding prose", () => {
  const prose = "Rule: Do not show paths like /private/example.\n\n";
  const options = { validateExisting: validate };
  const previous = block("one", "src/a.ts:1:2");
  const updated = block("one", "src/a.ts:3:5");
  const examples = entries(["one", "src/a.ts:3:5"]);
  expect(updateExampleBlocks(prose + previous, examples, options)).toEqual({
    text: prose + updated,
    stale: ["one"],
  });
});

it("copies only committed fixture bytes even when other content is staged", async () => {
  const repository = await roots.create("codegraph-doc-inputs-");
  const scratch = await roots.create("codegraph-doc-copy-");
  const name = "tests/fixtures/input.ts";
  const fixture = path.join(repository, name);
  fs.mkdirSync(path.dirname(fixture), { recursive: true });
  fs.writeFileSync(fixture, "export const origin = 'committed';\n");
  runGit(repository, ["init", "--template="]);
  runGit(repository, ["add", name]);
  runGit(repository, ["-c", "commit.gpgsign=false", "-c", `core.hooksPath=${scratch}`, "commit", "-m", "Fixture"]);
  fs.writeFileSync(fixture, "export const origin = 'staged';\n");
  fs.writeFileSync(path.join(repository, "tests", "staged.ts"), "export const unpublished = true;\n");
  runGit(repository, ["add", name, "tests/staged.ts"]);
  fs.writeFileSync(fixture, "export const origin = 'working tree';\n");
  const copy = copyCommittedFixture(repository, scratch, name);
  expect(path.relative(scratch, copy)).toBe(path.normalize(name));
  expect(fs.readFileSync(copy, "utf8")).toBe("export const origin = 'committed';\n");
  expect(() => copyCommittedFixture(repository, scratch, "tests/staged.ts")).toThrow();
  expect(fs.existsSync(path.join(scratch, "tests", "staged.ts"))).toBe(false);
});

it("does not expose the generator's inherited environment to a producer child", async () => {
  const scratch = fs.realpathSync(await roots.create("codegraph-doc-env-"));
  vi.stubEnv("CODEGRAPH_TEST_PLANTED_PRIVATE", "unpublished-from-parent");
  const child = `
    console.log(JSON.stringify({
      cwd: process.cwd(),
      privateValue: process.env.CODEGRAPH_TEST_PLANTED_PRIVATE ?? null,
      homes: Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        /^(HOME|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_.*|TMP.*|TEMP)$/.test(name))),
      update: process.env.CODEGRAPH_NO_UPDATE_CHECK,
      telemetry: process.env.DO_NOT_TRACK,
      color: process.env.NO_COLOR,
    }));
  `;
  expect(JSON.parse(runExampleNode(["-e", child], scratch))).toEqual({
    cwd: scratch,
    privateValue: null,
    homes: {
      HOME: scratch,
      USERPROFILE: scratch,
      APPDATA: scratch,
      LOCALAPPDATA: scratch,
      XDG_CACHE_HOME: scratch,
      XDG_CONFIG_DIRS: scratch,
      XDG_CONFIG_HOME: scratch,
      XDG_DATA_DIRS: scratch,
      XDG_DATA_HOME: scratch,
      XDG_RUNTIME_DIR: scratch,
      XDG_STATE_HOME: scratch,
      TEMP: scratch,
      TMP: scratch,
      TMPDIR: scratch,
    },
    update: "1",
    telemetry: "1",
    color: "1",
  });
});

it("allows the shared CI account name as a word but still rejects its home directory", () => {
  const check = createExamplePrivacyGuard({
    username: "runner",
    hostname: "ci-host",
    homeDirectories: ["/home/runner"],
    env: {},
  });
  expect(() => check("ci", "the test runner finished")).not.toThrow();
  expect(() => check("ci", "/home/runner/work/a.ts")).toThrow(/home directory/);
});
