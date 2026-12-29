import fs from "node:fs";
import path from "node:path";
import { cachedAnswer, DEFAULT_ANSWER_CACHE, readVerifiedAnswer } from "../shared/answer-cache.mjs";
import { ANSWER_LIMIT, decodeAnswers, encodeAnswers, FORMAT_VERSION } from "../shared/answers.mjs";
import { ANSWERS, inputSha, judgeSha, runJudge } from "./projects.mjs";

/**
 * @typedef {{ id: string, commit?: string, inputSha256: string, answerSha256: string, file?: string }} AnswerSet
 * @returns {{ judgeSha256: string, tools: { analyzer: string, rustc: string }, sets: AnswerSet[] }}
 */
export function readManifest() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ANSWERS, "manifest.json"), "utf8"));
  if (manifest.version !== FORMAT_VERSION || manifest.judgeSha256 !== judgeSha()) {
    throw new Error("The Rust judge changed; regenerate the answers.");
  }
  return manifest;
}

export async function loadAnswers(manifest, set, input, cacheDir = DEFAULT_ANSWER_CACHE) {
  if (inputSha(input) !== set.inputSha256) throw new Error(`Source changed for ${set.id}; regenerate Rust answers.`);
  const encoded = set.file
    ? readVerifiedAnswer(path.join(ANSWERS, set.file), set.answerSha256, ANSWER_LIMIT)
    : await cachedAnswer(cacheDir, set.answerSha256, ANSWER_LIMIT, async () => {
        const {
          tools,
          result: [data],
        } = await runJudge("answers", [input]);
        if (tools.analyzer !== manifest.tools.analyzer || tools.rustc !== manifest.tools.rustc) {
          throw new Error(`The Rust toolchain differs for ${set.id}.`);
        }
        return encodeAnswers({ ...data, tools });
      });
  return decodeAnswers(encoded);
}
