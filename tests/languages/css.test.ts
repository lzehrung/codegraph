import os from "node:os";
import path from "node:path";
import fsp from "node:fs/promises";
import { expect, it } from "vitest";
import { collectGraph, collectModuleSpecifiersFromSource } from "../../src/graphs.js";
import { supportById } from "../../src/languages.js";
import { byStylesheetEngine } from "../helpers/engine.js";
import { runLanguageTests } from "./runner.js";
import type { LanguageTestDefinition } from "./types.js";

const selector = { file: "base.css", line: 1 };
const selectorDifference = "a CSS selector declaration";
const definition: LanguageTestDefinition = {
  id: "css",
  samples: [
    {
      name: "chunks CSS rules",
      sourceFile: "css.sample.css",
      exactChunks: [
        { type: "comment", kind: "comment", startLine: 1, endLine: 1 },
        { type: "misc", kind: "code", startLine: 2, endLine: 3 },
        { type: "rule", kind: "rule", startLine: 4, endLine: 8 },
        { type: "rule", kind: "rule", startLine: 9, endLine: 13 },
        { type: "media", kind: "rule", startLine: 14, endLine: 19 },
        { type: "rule", kind: "rule", startLine: 15, endLine: 19 },
        { type: "keyframes", kind: "rule", startLine: 20, endLine: 27 },
      ],
    },
  ],
  parity: {
    sampleDir: "css",
    exact: {
      dependencyGraph: [
        {
          from: "main.css",
          to: { type: "external", name: "./missing.css" },
        },
        {
          from: "main.css",
          to: { type: "external", name: "cdn-bg" },
        },
        {
          from: "main.css",
          to: { type: "file", path: "base.css" },
        },
        {
          from: "main.css",
          to: { type: "file", path: "composed.css" },
        },
        {
          from: "main.css",
          to: { type: "file", path: "print.css" },
        },
        {
          from: "main.css",
          to: { type: "file", path: "theme.css" },
        },
        {
          from: "main.css",
          to: { type: "file", path: "tokens.css" },
        },
      ],
      references: [
        {
          name: "lists the CSS selector declaration",
          ...selector,
          column: 2,
          ...byStylesheetEngine(selectorDifference, { expectedStatus: "not_found" } as const, {
            expectedStatus: "ok",
            references: [selector],
          } as const satisfies { expectedStatus: "ok"; references: [typeof selector] }),
        },
      ],
    },
    goToDefinition: [
      {
        name: "opens the CSS selector declaration",
        ...selector,
        column: 2,
        ...byStylesheetEngine(
          selectorDifference,
          { expectedStatus: "not_found" } as const,
          {
            expectedStatus: "ok",
            expectedDefinition: selector,
          } as const,
        ),
      },
    ],
    absentDependencyGraph: [
      {
        from: "main.css",
        to: { type: "file", path: "theme.ts" },
      },
    ],
  },
};

runLanguageTests(definition);

it("extracts stylesheet dependencies only at statement boundaries", () => {
  const support = supportById("css")!;
  const specifiers = collectModuleSpecifiersFromSource(support, '@import "./print.css" screen;');
  expect(specifiers).toEqual([{ spec: "./print.css", resolutionKind: "stylesheet" }]);

  const source = [
    '@value primary from "./one.css";',
    '.box { composes: base from "./two.css"; }',
    'invalid composes: base from "./not-a-boundary.css";',
    'invalid @value primary from "./not-a-value.css";',
    'before\u2028@value accent from "./three.css";',
    'before\u2029@value spacing: "./four.css";',
  ].join("\n");
  expect(
    collectModuleSpecifiersFromSource(support, source)
      .map((entry) => entry.spec)
      .sort(),
  ).toEqual(["./four.css", "./one.css", "./three.css", "./two.css"]);
});

it("resolves bare stylesheet imports relative to their importing file", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-css-bare-import-"));
  const mainFile = path.join(root, "main.css").replace(/\\/g, "/");
  const themeFile = path.join(root, "theme.css").replace(/\\/g, "/");
  await Promise.all([
    fsp.writeFile(mainFile, '@import "theme.css";\n', "utf8"),
    fsp.writeFile(themeFile, ".theme {}\n", "utf8"),
  ]);
  try {
    const graph = await collectGraph(root, [mainFile, themeFile]);
    expect(
      graph.edges.some((edge) => edge.from === mainFile && edge.to.type === "file" && edge.to.path === themeFile),
    ).toBe(true);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
