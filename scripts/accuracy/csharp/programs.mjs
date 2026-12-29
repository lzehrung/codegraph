#!/usr/bin/env node
/**
 * Stores what the compiler says about the small programs that the tests of C# are made of, as far as they compile.
 *
 *   node scripts/accuracy/csharp/programs.mjs [more.json]
 *
 * Without a file, the stored programs are judged again. The file holds further ones: `[{ "Use.cs": "class Use { }" }]`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ANSWER_LIMIT, decodeAnswers, encodeAnswers } from "../shared/answers.mjs";
import { packText, readPacked } from "../shared/files.mjs";
import { REPO } from "../shared/projects.mjs";
import { declarationRecords, runJudge } from "./projects.mjs";

const PROGRAMS = path.join(REPO, "tests/accuracy/csharp/programs.json.gz");
/** The container gets no more programs at once. */
export const BATCH = 250;
const VERSIONS = [5, 6, 7, 8, 9, 10].map((version) => `NET${version}_0_OR_GREATER`);
export const VIEW = {
  defines: ["NET", "NETCOREAPP", "NET10_0", "NETCOREAPP3_1_OR_GREATER", ...VERSIONS],
  otherDefines: [],
  usings: [],
  language: "preview",
  nullable: true,
  missingInputs: true,
};

const stored = () => JSON.parse(readPacked(PROGRAMS, ANSWER_LIMIT));

/** Each program with the texts of its files and what the compiler says about their names. */
export function readPrograms() {
  return stored().map(({ texts, answers }) => ({ texts, ...decodeAnswers(JSON.stringify(answers)) }));
}

async function judge(programs) {
  const kept = [];
  for (let start = 0; start < programs.length; start += BATCH) {
    const some = programs.slice(start, start + BATCH);
    const input = some.map((texts, at) => ({
      id: String(at),
      sources: Object.entries(texts).map(([file, text]) => ({ file, text })),
      view: VIEW,
    }));
    const { result, roslyn } = await runJudge({ action: "collect", projects: input });
    for (const [at, { sites, diagnostics }] of result.entries()) {
      if (diagnostics.length) continue;
      const files = Object.keys(some[at]);
      const text = encodeAnswers({ tools: { roslyn }, files, sites, declarations: declarationRecords(sites) });
      kept.push({ texts: Object.values(some[at]), answers: JSON.parse(text) });
    }
  }
  return kept;
}

async function main() {
  const known = fs.existsSync(PROGRAMS) ? stored() : [];
  const programs = known.map(({ texts, answers }) =>
    Object.fromEntries(answers.files.map((file, at) => [file, texts[at]])),
  );
  if (process.argv[2]) programs.push(...JSON.parse(fs.readFileSync(process.argv[2], "utf8")));
  const each = new Map(programs.map((program) => [JSON.stringify(Object.entries(program).sort()), program]));
  const kept = await judge([...each.values()]);
  fs.writeFileSync(PROGRAMS, packText(JSON.stringify(kept)));
  console.log(`${kept.length} of ${each.size} programs compile, ${fs.statSync(PROGRAMS).size} bytes`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
