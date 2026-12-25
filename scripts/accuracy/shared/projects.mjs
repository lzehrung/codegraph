import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("../../../", import.meta.url));

export function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true }).trim();
}

export function requireRegularInput(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("The answer tree contains a link or special file.");
}

export function inputRevision(project) {
  if (project.commit) return project.commit;
  const rev = git(REPO, "log", "-1", "--format=%H", "--", project.dir);
  if (!/^[\da-f]{40}$/.test(rev)) throw new Error(`Commit the fixture source first: ${project.dir}.`);
  return rev;
}

// Line endings are normalized so a digest does not depend on the checkout.
export function textDigest(text) {
  return createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("hex");
}

export function inputDigest(root, files) {
  const hash = createHash("sha256");
  for (const file of [...files].sort()) {
    const text = fs.readFileSync(path.join(root, file), "utf8").replaceAll("\r\n", "\n");
    hash.update(JSON.stringify([file, text])).update("\n");
  }
  return hash.digest("hex");
}

export function copyInput(src, dst, files) {
  for (const file of files) {
    const source = path.join(src, file);
    requireRegularInput(source);
    const target = path.join(dst, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
}

export async function withTempTree(callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-answers-"));
  try {
    return await callback(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
