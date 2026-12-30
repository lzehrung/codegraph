import fs from "node:fs";
import path from "node:path";
import { cachedAnswer, DEFAULT_ANSWER_CACHE, readVerifiedAnswer } from "../shared/answer-cache.mjs";
import { ANSWER_LIMIT, decodeAnswers, encodeAnswers, FORMAT_VERSION } from "../shared/answers.mjs";
import { positionKey } from "../shared/scorer.mjs";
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

/**
 * Leaves out the places where the judge asks for something else than a name. The start of the bracket in `items[0]` is the end of
 * `items` as well, so nobody can ask for the bracket alone. `Self` is a trait or a type, and `self` or `super` a module, but
 * none of them writes its name.
 * The analyzer sees no name in the body of a macro, nor in what is handed to a macro of a crate that is not there.
 */
export function writtenNames(data) {
  const isBehindName = (site, i) => {
    const before = data.sites[i - 1];
    const isInLine = before?.at[0] === site.at[0] && before.at[1] === site.at[1];
    return isInLine && before.at[2] + before.name.length === site.at[2];
  };
  const sites = data.sites.filter((site, i) => site.role !== "operator" || !isBehindName(site, i));
  const names = new Map(sites.map((site) => [positionKey(site.at), site.name]));
  const isAlias = ({ name, targets }) =>
    ["Self", "self", "super", "crate"].includes(name) && targets.length && names.get(positionKey(targets[0])) !== name;
  const aliases = Map.groupBy(sites.filter(isAlias), (site) => positionKey(site.targets[0]));
  const declarations = data.declarations.map((each) => {
    const own = aliases.get(positionKey(each.at)) ?? [];
    return own.length ? { ...each, dropped: [...(each.dropped ?? []), ...own.map(({ at }) => at)] } : each;
  });
  return { ...data, declarations, sites, hasUnseen: true };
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
  return writtenNames(decodeAnswers(encoded));
}
