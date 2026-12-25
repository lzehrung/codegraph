import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Ineligible, resolveFile } from "./format.mjs";

const { lstatSync, readFileSync } = fs;
const settings = new Set(["core.ignorecase", "core.autocrlf"]);

function git(root, args, input) {
  return execFileSync("git", args, { cwd: root, windowsHide: true, input, maxBuffer: 64 * 1024 * 1024 });
}

// Only fixture trees. No config dump, reflog, object database, author, commit ID or remote.
// A file's worktree bytes are already in the journal. The index and HEAD may have two different versions of it.
export function gitImage(root, save, subtree = false) {
  const ids = new Map();
  const rows = (args) =>
    git(root, args)
      .toString()
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const split = line.indexOf("\t");
        const name = line.slice(split + 1);
        const [mode, type, suffix] = line.slice(0, split).split(" ");
        if (!["100644", "100755", "120000"].includes(mode) || (type !== "blob" && suffix !== "0"))
          throw new Ineligible("submodule or conflicted index");
        const id = type === "blob" ? suffix : type;
        const row = { path: name, mode };
        if (!ids.has(id)) ids.set(id, []);
        ids.get(id).push(row);
        return row;
      });
  // An existing discovery plan can belong to a checked-in sample. Even then only project the fixture subtree.
  const staged = rows(["ls-files", "--stage", "-z", "--", "."]);
  const head = git(root, ["rev-parse", "--revs-only", "HEAD"]).length
    ? rows(["ls-tree", "-rz", "HEAD", "--", "."])
    : null;
  if (ids.size) {
    const data = git(root, ["cat-file", "--batch"], [...ids.keys()].join("\n") + "\n");
    let offset = 0;
    for (const [id, entries] of ids) {
      const end = data.indexOf(10, offset);
      const [object, type, length] = data.toString("ascii", offset, end).split(" ");
      if (object !== id || type !== "blob") throw new Ineligible("missing Git blob");
      offset = end + 1;
      const blob = save(data.subarray(offset, offset + Number(length)));
      for (const entry of entries) entry.blob = blob;
      offset += Number(length) + 1;
    }
  }
  if (subtree) return { staged, head };
  const info = path.join(root, ".git", "info");
  const file = path.join(info, "exclude");
  if (lstatSync(info, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Ineligible("linked Git metadata");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Ineligible("linked Git exclude file");
  const exclude = stat ? { path: ".git/info/exclude", blob: save(readFileSync(file)) } : null;
  // Request only file-discovery settings. The format version is present even when neither override is set.
  const rowsOfConfig = git(root, [
    "config",
    "--local",
    "-z",
    "--get-regexp",
    "^core\\.(ignorecase|autocrlf|repositoryformatversion)$",
  ]);
  const config = {};
  for (const row of rowsOfConfig.toString().split("\0")) {
    const [name, value] = row.split("\n");
    if (settings.has(name)) config[name] = value;
  }
  return { staged, head, exclude, config };
}

export function restoreGit(root, step, read) {
  if (!fs.existsSync(path.join(root, ".git"))) git(root, ["init", "-q", "--template=", "-b", "main"]);
  for (const [key, value] of Object.entries(step.config ?? {})) {
    if (!settings.has(key)) throw new Error("invalid fixture Git setting");
    git(root, ["config", "--local", key, value]);
  }
  const info = path.join(root, ".git", "info");
  const exclude = path.join(info, "exclude");
  if (step.exclude) {
    fs.mkdirSync(info, { recursive: true });
    fs.writeFileSync(exclude, read(step.exclude));
  } else fs.rmSync(exclude, { force: true });
  const objects = new Map();
  const stage = (entries) => {
    git(root, ["read-tree", "--empty"]);
    const lines = [];
    for (const entry of entries) {
      resolveFile(root, entry.path);
      if (!["100644", "100755", "120000"].includes(entry.mode)) throw new Error("invalid Git mode");
      if (!objects.has(entry.blob))
        objects.set(entry.blob, git(root, ["hash-object", "-w", "--stdin"], read(entry)).toString().trim());
      lines.push(`${entry.mode} ${objects.get(entry.blob)}\t${entry.path}\0`);
    }
    if (lines.length) git(root, ["update-index", "-z", "--index-info"], lines.join(""));
  };
  if (step.head) {
    stage(step.head);
    const tree = git(root, ["write-tree"]).toString().trim();
    const identity = "Fixture <fixture@example.test> 1700000000 +0000";
    const contents = `tree ${tree}\nauthor ${identity}\ncommitter ${identity}\n\nfixture\n`;
    const head = git(root, ["hash-object", "-t", "commit", "-w", "--stdin"], contents).toString().trim();
    git(root, ["update-ref", "HEAD", head]);
  }
  stage(step.staged);
}
