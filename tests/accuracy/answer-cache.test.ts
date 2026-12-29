import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { cachedAnswer } from "../../scripts/accuracy/shared/answer-cache.mjs";
import { packText } from "../../scripts/accuracy/shared/files.mjs";
import { textDigest } from "../../scripts/accuracy/shared/projects.mjs";
import { createTempRootRegistry } from "../helpers/filesystem.js";

const roots = createTempRootRegistry();
const expected = '{"targets":[1]}';
const changed = '{"targets":[2]}';
const digest = textDigest(expected);
const limit = 256;

it("regenerates a missing answer once and refuses a mismatched stored answer", async () => {
  const root = await roots.create("cg-answer-cache");
  await expect(cachedAnswer(root, digest, limit, () => expected)).resolves.toBe(expected);
  await expect(cachedAnswer(root, digest, limit, () => changed)).resolves.toBe(expected);
  writeFileSync(path.join(root, `${digest}.json.gz`), packText(changed));
  await expect(cachedAnswer(root, digest, limit, () => expected)).rejects.toThrow("do not match the manifest");
});

it("does not publish regenerated answers that disagree with the manifest", async () => {
  const root = await roots.create("cg-answer-cache");
  await expect(cachedAnswer(root, digest, limit, () => changed)).rejects.toThrow("do not match the manifest");
  expect(existsSync(path.join(root, `${digest}.json.gz`))).toBe(false);
});
