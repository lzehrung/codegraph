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

export const normalizedText = (bytes) => bytes.toString("utf8").replaceAll("\r\n", "\n");

export const trackedFiles = (dir, isSource) => git(REPO, "ls-files", "-z", "--", dir).split("\0").filter(isSource);

/** The text of fixture files, by their path below `dir`. */
export function readFixture(dir, files) {
  return Object.fromEntries(
    files.map((file) => {
      const source = path.join(REPO, file);
      requireRegularInput(source);
      return [file.slice(dir.length + 1), normalizedText(fs.readFileSync(source))];
    }),
  );
}

/** The bytes of the wanted files of a pinned commit, from Git's objects: nothing is checked out. */
export function pinnedFiles(directory, { id, commit }, wanted, roots = ["."]) {
  const checkout = path.join(directory, id);
  const repository = fs.existsSync(checkout) ? checkout : `${checkout}.git`;
  if (git(repository, "rev-parse", "--verify", `${commit}^{commit}`) !== commit)
    throw new Error(`Missing pinned commit for ${id}`);
  const entries = git(repository, "ls-tree", "-rz", commit, "--", ...roots)
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf("\t");
      return [entry.slice(tab + 1), ...entry.slice(0, tab).split(" ")];
    })
    .filter(([file]) => wanted(file));
  for (const [file, mode, type] of entries) {
    if (type !== "blob" || !["100644", "100755"].includes(mode)) throw new Error(`Non-regular corpus source ${file}`);
  }
  const blobs = execFileSync("git", ["-C", repository, "cat-file", "--batch"], {
    input: `${entries.map(([, , , sha]) => sha).join("\n")}\n`,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  let cursor = 0;
  return new Map(
    entries.map(([file, , , sha]) => {
      const end = blobs.indexOf(10, cursor);
      const header = blobs.subarray(cursor, end).toString("ascii");
      const size = Number(header.split(" ").at(-1));
      if (end < 0 || !header.startsWith(`${sha} blob `) || !Number.isSafeInteger(size) || blobs[end + 1 + size] !== 10)
        throw new Error(`Invalid source blob for ${file}`);
      cursor = end + size + 2;
      return [file, blobs.subarray(end + 1, cursor - 1)];
    }),
  );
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
