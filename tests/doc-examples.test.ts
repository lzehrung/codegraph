import { expect, it } from "vitest";
import { fenceExample, normalizeExample, updateExampleBlocks } from "../scripts/docs/doc-examples-lib.mjs";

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
