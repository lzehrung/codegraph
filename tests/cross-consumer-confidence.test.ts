import { readFile } from "node:fs/promises";
import { isSyntaxProjectionLimitError } from "../src/indexer/parse-context.js";

import { expect, it } from "vitest";
import { discoverAnswerRoots, identifierSites } from "../scripts/answer-snapshot-lib.mjs";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import path from "node:path";
import { supportForFile } from "../src/languages.js";
import { snapshotOf } from "./helpers/warm-builds.js";
import {
  buildProjectIndex,
  buildProjectIndexFromFiles,
  findReferences,
  goToDefinition,
  symbolId,
} from "../src/index.js";
import { ensureParsedContextForIndex } from "../src/indexer/parsed-cache.js";
import { PREFERS_RUST } from "./helpers/engine.js";
import { readScenarioSources } from "./call-form-matrix/harness.js";
import { ALL_CELLS } from "./call-form-matrix/index.js";
import { scenarioCells } from "./call-form-matrix/scenarios/cells.js";
import { SCENARIOS } from "./call-form-matrix/scenarios/index.js";
import { LANGUAGE_ORDER } from "./call-form-matrix/types.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

/** A likely target can help a reader. It cannot prove a reference list or an edit. Only the Rust engine gives one. */
it.runIf(PREFERS_RUST)(
  "keeps every low-confidence target partial and unsafe across edge and call-form projects",
  async () => {
    const failures: string[] = [];
    async function check(root: string, label: string, files?: string[]) {
      const options = { cache: "off", threads: 1, useNativeWorkers: false, logLevel: "silent" } as const;
      const index = files
        ? await buildProjectIndexFromFiles(root, files, options)
        : await buildProjectIndex(root, options);
      let snapshot: Awaited<ReturnType<typeof snapshotOf>> | undefined;
      const checked = new Set<string>();
      for (const { file } of index.byFile.values()) {
        if (!supportForFile(file, index.languageExtensions)) continue;
        const parsed = await ensureParsedContextForIndex(index, file).catch((error: unknown) => {
          if (!isSyntaxProjectionLimitError(error)) throw error;
          return undefined;
        });
        // The native index can still answer in a file too deep to project into JS.
        const sites = parsed
          ? identifierSites(parsed)
          : (await readFile(file, "utf8")).split("\n").flatMap((line, i) =>
              Array.from(line.matchAll(/[\p{ID_Start}_$][\p{ID_Continue}$]*/gu), (match) => ({
                line: i + 1,
                column: match.index + 1,
                text: match[0],
              })),
            );
        for (const { line, column, text } of sites) {
          const answer = await goToDefinition(index, { file, line, column }, parsed);
          if (answer.status !== "ok" || answer.provenance?.confidence !== "low") continue;
          const target = answer.definition;
          const handle = symbolId(target);
          if (checked.has(handle)) continue;
          checked.add(handle);
          const where = `${label} ${file}:${line}:${column} ${text} -> ${handle}`;
          const refs = await findReferences(index, { file: target.file, ...target.range.start });
          if (refs.status !== "ok" || refs.referenceCoverage.state !== "partial")
            failures.push(`${where}: not partial`);
          const newName = /^\p{Lu}/u.test(target.localName) ? "ChangedName" : "changedName";
          snapshot ??= await snapshotOf(root, index);
          const preview = await previewRenameInSnapshot(snapshot, { root, handle, newName });
          if (preview.safe) failures.push(`${where}: safe rename`);
        }
      }
    }
    for (const { name, projects } of discoverAnswerRoots()) {
      if (!name.startsWith("edge-corpus-")) continue;
      for (const { directory, label } of projects) await check(directory, label);
    }
    async function cell(id: string, files: Readonly<Record<string, string>>) {
      const input = Object.entries(files).map(([path, contents]) => ({ path, contents }));
      const root = await createTempProjectRoot("cg-confidence-", input);
      await check(
        root,
        id,
        input.map((entry) => path.join(root, entry.path)),
      );
    }
    for (const { id, files, moved } of ALL_CELLS) {
      await cell(id, files);
      if (moved) await cell(`${id} moved`, moved.files);
    }
    for (const language of LANGUAGE_ORDER) {
      for (const { id, files } of scenarioCells(language, SCENARIOS[language])) {
        await cell(id, readScenarioSources(files).sources);
      }
    }
    expect(failures).toEqual([]);
  },
  120_000,
);
