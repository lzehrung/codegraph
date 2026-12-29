import fs from "node:fs";
import path from "node:path";
import { cachedAnswer, readVerifiedAnswer } from "../shared/answer-cache.mjs";
import { ANSWER_LIMIT, decodeAnswers, encodeAnswers, FORMAT_VERSION } from "../shared/answers.mjs";
import { judgeSha, runJudge, tools } from "./judge.mjs";
import { answers } from "./model.mjs";
import { ANSWERS, inputSha } from "./projects.mjs";

export const encodeJvmAnswers = (data) => encodeAnswers({ ...data, tools });

export function readManifest() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ANSWERS, "manifest.json"), "utf8"));
  if (manifest.version !== FORMAT_VERSION || manifest.judgeSha256 !== judgeSha()) {
    throw new Error("The JVM judge changed; regenerate the answers.");
  }
  return manifest;
}

export async function loadAnswers(set, project, toolchain, cacheDir) {
  if (set.inputSha256 !== inputSha(project)) throw new Error(`Source changed for ${set.id}; regenerate answers.`);
  const encoded = set.file
    ? readVerifiedAnswer(path.join(ANSWERS, set.file), set.answerSha256, ANSWER_LIMIT)
    : await cachedAnswer(cacheDir, set.answerSha256, ANSWER_LIMIT, async () => {
        const [result] = await runJudge(toolchain, "collect", [project]);
        return encodeJvmAnswers(answers(project, result));
      });
  return decodeAnswers(encoded);
}
