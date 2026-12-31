import fs from "node:fs";
import path from "node:path";
import { cachedAnswer, readVerifiedAnswer } from "../shared/answer-cache.mjs";
import { ANSWER_LIMIT, decodeAnswers, encodeAnswers, FORMAT_VERSION } from "../shared/answers.mjs";
import { ANSWERS, inputSha, judgeSha, runJudge } from "./projects.mjs";

export function encodeCpp(data, tools) {
  const { relations, disagreements, errors } = data;
  return encodeAnswers({ ...data, tools: { ...tools, relations, disagreements, errors } });
}

export function readManifest(directory = ANSWERS) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
  if (manifest.version !== FORMAT_VERSION || manifest.judgeSha256 !== judgeSha())
    throw new Error("The Clang judge changed; regenerate its answer manifest.");
  return manifest;
}

export async function loadAnswers(manifest, set, input, cache, directory = ANSWERS) {
  if (inputSha(input) !== set.inputSha256) throw new Error(`Source changed for ${set.id}; regenerate Clang answers.`);
  const encoded = set.file
    ? readVerifiedAnswer(path.join(directory, set.file), set.answerSha256, ANSWER_LIMIT)
    : await cachedAnswer(cache, set.answerSha256, ANSWER_LIMIT, async () => {
        const {
          tools,
          result: [data],
        } = await runJudge("answers", [input]);
        if (tools.clang !== manifest.tools.clang) throw new Error("Clang version changed.");
        return encodeCpp(data, tools);
      });
  const { relations, disagreements, errors } = JSON.parse(encoded);
  return { ...decodeAnswers(encoded), relations, disagreements, errors };
}
