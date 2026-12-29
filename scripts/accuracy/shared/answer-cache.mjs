import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { packText, readPacked } from "./files.mjs";
import { textDigest } from "./projects.mjs";

export const DEFAULT_ANSWER_CACHE = path.join(os.homedir(), ".cache", "codegraph", "accuracy-answers");

function answerPath(directory, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error(`Invalid answer digest: ${digest}`);
  return path.join(directory, `${digest}.json.gz`);
}
function verify(actual, digest, at) {
  if (actual !== digest)
    throw new Error(`Answers at ${at} do not match the manifest (expected ${digest}, got ${actual}).`);
}

export function readVerifiedAnswer(file, digest, limit) {
  const text = readPacked(file, limit);
  verify(textDigest(text), digest, file);
  return text;
}

/** Publish only a complete gzip, even if another scorer is reading the same digest. */
export function storeCachedAnswer(directory, text, expected) {
  const digest = textDigest(text);
  const file = answerPath(directory, digest);
  if (expected !== undefined) verify(digest, expected, answerPath(directory, expected));
  fs.mkdirSync(directory, { recursive: true });
  const staging = fs.mkdtempSync(path.join(directory, ".answer-"));
  try {
    const temporary = path.join(staging, "answer.json.gz");
    fs.writeFileSync(temporary, packText(text));
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return digest;
}

export async function cachedAnswer(directory, digest, limit, generate) {
  const file = answerPath(directory, digest);
  try {
    return readVerifiedAnswer(file, digest, limit);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const text = await generate();
  if (Buffer.byteLength(text) > limit) throw new Error(`Generated answers for ${digest} exceed the size limit.`);
  storeCachedAnswer(directory, text, digest);
  return text;
}
