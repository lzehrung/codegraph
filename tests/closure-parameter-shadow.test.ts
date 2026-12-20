import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  symbolId,
  type ProjectIndex,
} from "../src/index.js";
import { defNodeId } from "../src/graphs/symbol-graph.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { closureParameterShadowCell } from "./helpers/closure-parameter-shadow-fixture.js";
import {
  assertConsumerAgreement,
  buildConsumerAgreementFixture,
  disposeConsumerAgreementFixture,
} from "./helpers/consumer-agreement.js";
import { snapshotOf } from "./helpers/warm-builds.js";

const languages = ["rust", "swift", "csharp", "js", "ts", "tsx"] as const;
const caches = ["memory", "disk"] as const;
const buildOptions = { cache: "off" as const, threads: 1, useNativeWorkers: false };

it.each(languages.flatMap((language) => caches.map((cache) => ({ language, cache }))))(
  "keeps $language closure parameter bindings correct across $cache updates",
  async ({ language, cache }) => {
    const cell = closureParameterShadowCell(language);
    const { file: relative, token } = cell.use;
    const source = cell.files[relative]!;
    const lines = source.split("\n");
    const position = (line: number) => ({ line, column: lines[line - 1]!.indexOf(token) + 1 });
    const { line: enclosingLine } = cell.decoy;
    const declaration = position(enclosingLine);
    const plainUse = position(enclosingLine + 1);
    const parameter = position(cell.expected.line);
    const closureUse = position(cell.use.line);
    const closureCaller = cell.extraEdges[1]!.fromName;
    const root = await mkTmpDir("cg-closure-parameter-");
    const cacheDir = await mkTmpDir("cg-closure-parameter-cache-");
    const file = path.join(root, relative);
    const renamed = path.join(root, `renamed-${relative}`);
    const options = { ...buildOptions, cache, cacheDir };

    const site = (p: { line: number; column: number }) => `${p.line}:${p.column}`;
    const check = async (index: ProjectIndex, current: string, shadowed: boolean | undefined, phase: string) => {
      const closure = await goToDefinition(index, { file: current, ...closureUse });
      if (shadowed === undefined) {
        expect(closure.status, phase).toBe("not_found");
        const graph = await buildSymbolGraphDetailed(index);
        expect(
          graph.edges.some((edge) => edge.label === "calls"),
          phase,
        ).toBe(false);
        return;
      }
      const plain = await goToDefinition(index, { file: current, ...plainUse });
      const refs = await findReferences(index, { file: current, ...declaration });
      if (refs.status !== "ok") throw new Error(`${phase}: findReferences returned ${refs.status}`);
      const snapshot = shadowed ? await snapshotOf(root, index) : undefined;
      const graph = snapshot?.symbolGraph ?? (await buildSymbolGraphDetailed(index));
      const outer = defNodeId(refs.definition);
      const callers = graph.edges
        .filter((edge) => edge.label === "calls" && edge.to === outer)
        .map((edge) => `${graph.nodes.get(edge.from)?.name}@${edge.site && site(edge.site.range.start)}`)
        .sort();
      const parameterRefs = shadowed ? await findReferences(index, { file: current, ...parameter }) : undefined;
      expect(
        {
          closure: closure.status === "ok" ? site(closure.definition.range.start) : closure.status,
          outside: plain.status === "ok" ? site(plain.definition.range.start) : plain.status,
          outerRefs: refs.references.map((ref) => site(ref.range.start)).sort(),
          parameterRefs:
            parameterRefs?.status === "ok"
              ? parameterRefs.references.map((ref) => site(ref.range.start)).sort()
              : parameterRefs?.status,
          callers,
        },
        phase,
      ).toEqual({
        closure: site(shadowed ? parameter : declaration),
        outside: site(declaration),
        outerRefs: [site(declaration), site(plainUse), ...(shadowed ? [] : [site(closureUse)])].sort(),
        parameterRefs: shadowed ? [site(parameter), site(closureUse)].sort() : undefined,
        callers: [`plain@${site(plainUse)}`, ...(shadowed ? [] : [`${closureCaller}@${site(closureUse)}`])].sort(),
      });
      if (!snapshot) return;
      const binder = await goToDefinition(index, { file: current, ...parameter });
      if (binder.status !== "ok") throw new Error(`${phase}: parameter navigation returned ${binder.status}`);
      for (const [definition, expected, use] of [
        [refs.definition, declaration, plainUse],
        [binder.definition, parameter, closureUse],
      ] as const) {
        const rename = await previewRenameInSnapshot(snapshot, {
          root,
          handle: symbolId(definition),
          newName: "renamed",
        });
        expect(rename, `${phase}: rename at ${site(expected)}`).toMatchObject({
          safe: true,
          target: { location: { file: relative, range: { start: expected } } },
        });
        expect(
          rename.edits.map((edit) => `${edit.file}:${site(edit.range.start)}:${edit.oldText}:${edit.newText}`).sort(),
          phase,
        ).toEqual([expected, use].map((position) => `${relative}:${site(position)}:${token}:renamed`).sort());
      }
    };

    const compare = async (phase: string, current: string, shadowed?: boolean) => {
      await check(await buildProjectIndex(root, buildOptions), current, shadowed, `${phase}: cold`);
      await check(await buildProjectIndexIncremental(root, options), current, shadowed, `${phase}: warm`);
      if (cache === "disk") {
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
        await check(await buildProjectIndex(root, options), current, shadowed, `${phase}: reopened`);
      }
    };

    try {
      await fs.writeFile(file, source);
      await buildProjectIndex(root, options);
      await compare("shadowed", file, true);
      const start = parameter.column - 1;
      const parameterLine = lines[parameter.line - 1]!;
      lines[parameter.line - 1] = `${parameterLine.slice(0, start)}run${parameterLine.slice(start + token.length)}`;
      await fs.writeFile(file, lines.join("\n"));
      await compare("retargeted to enclosing function", file, false);
      await fs.rename(file, renamed);
      await compare("moved", renamed, false);
      await fs.rename(renamed, file);
      await compare("renamed back", file, false);
      await fs.rm(file);
      await compare("deleted", file);
      await fs.writeFile(file, source);
      await compare("restored shadowed call", file, true);
    } finally {
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  },
);

it("keeps inherited C# calls in a different file without attributing the delegate call to the base method", async () => {
  const cell = closureParameterShadowCell("csharp");
  const file = cell.use.file;
  const base = { file: "Base.cs", line: 2, token: "hit" };
  const fixture = await buildConsumerAgreementFixture("cg-inherited-closure-parameter-", {
    [base.file]: "class Base {\n    protected static int hit(int value) => value;\n}\n",
    [file]: cell.files[file]!.replace("class Calls {", "class Calls : Base {").replace(
      "    static int hit(int value) => value;",
      "",
    ),
  });
  try {
    await assertConsumerAgreement(fixture, {
      ...cell.use,
      expected: cell.expected,
      requireCompleteCoverage: true,
    });
    await assertConsumerAgreement(fixture, {
      ...cell.use,
      mustNotMatch: base,
      provablyNotAReference: true,
      absentEdge: { label: "calls", from: { file, name: "owner" } },
    });
    await assertConsumerAgreement(fixture, {
      file,
      line: cell.decoy.line + 1,
      token: "hit",
      expected: base,
      edges: [{ label: "calls", from: { file, name: "plain" } }],
    });
  } finally {
    await disposeConsumerAgreementFixture(fixture);
  }
});

it("does not declare Swift closure parameters from wildcards or error recovery", async () => {
  const relative = "Recovery.swift";
  const fixture = await buildConsumerAgreementFixture("cg-swift-closure-recovery-", {
    [relative]: [
      "let discarded = { (_: () -> Void) in }",
      "let escaped = { (`var`: () -> Void) in",
      "    `var`()",
      "}",
      "func broken() {",
      "# { (var: () -> Void) in `var`() }",
      "",
    ].join("\n"),
  });
  try {
    const file = path.join(fixture.root, relative);
    for (const [line, column] of [
      [1, 20],
      [6, 6],
      [6, 26],
    ] as const) {
      expect.soft((await goToDefinition(fixture.index, { file, line, column })).status).toBe("not_found");
      expect.soft((await findReferences(fixture.index, { file, line, column })).status).toBe("not_found");
    }
    await assertConsumerAgreement(fixture, {
      file: relative,
      line: 3,
      token: "`var`",
      expected: { file: relative, line: 2 },
    });
  } finally {
    await disposeConsumerAgreementFixture(fixture);
  }
});
