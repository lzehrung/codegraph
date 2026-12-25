import fs from "node:fs";
import path from "node:path";
import { Ineligible, digest, relative, resolveFile } from "./format.mjs";
import { gitImage, restoreGit } from "./git.mjs";

// Bind before the subject installs spies. Never follow a link to acquire bytes, or walk an ancestor to discover inputs.
const { lstatSync, readFileSync, readlinkSync, realpathSync, readdirSync } = fs;
const generated = [".codegraph", ".codegraph-cache"];

export function checkRoot(root, allowed) {
  const within = allowed.some((base) => {
    const name = path.relative(base, root);
    return !path.isAbsolute(name) && name !== ".." && !name.startsWith(`..${path.sep}`);
  });
  if (!within || path.relative(root, realpathSync(root))) throw new Ineligible("uncontrolled or aliased fixture root");
}

export function putBlob(blobs, bytes) {
  const hash = digest(bytes);
  blobs[hash] ??= bytes.toString("base64");
  return hash;
}

export function getBlob(blobs, hash, name) {
  if (!Object.hasOwn(blobs, hash)) throw new Error(`missing blob for ${name}`);
  const bytes = Buffer.from(blobs[hash], "base64");
  if (digest(bytes) !== hash) throw new Error(`incorrect blob for ${name}`);
  return bytes;
}

// Cache metadata is an eligibility check, never fixture content. These two files publish the generation;
// auxiliary artifacts (e.g. the session's detailed graph) can legitimately be added after publication.
export function diskGeneration(directory) {
  return ["manifest.json", "project-index-snapshot.json"]
    .map((name) => {
      const stat = lstatSync(path.join(directory, name), { bigint: true, throwIfNoEntry: false });
      return stat && `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    })
    .join("/");
}

// A journal has one closed world. Every unlisted path is absent, including negative resolver probes.
// Stat tokens model equality, not the machine clock. The inode is used only to distinguish a move from a copy.
export function journal(root, blobs, steps, protect, cacheDirs = new Set()) {
  let previous = new Map();
  const history = new Map();
  let priorGit;
  const recordGit = (subtree) => {
    const git = gitImage(
      root,
      (bytes) => {
        protect(bytes);
        return putBlob(blobs, bytes);
      },
      subtree,
    );
    const key = JSON.stringify(git);
    if (key !== priorGit) steps.push({ op: "git", ...git });
    priorGit = key;
  };
  function image(verify) {
    const current = new Map();
    const visit = (directory) => {
      for (const name of readdirSync(directory).sort()) {
        if (generated.includes(name)) continue;
        if (cacheDirs.has(directory) && /^project-[a-f0-9]{64}$/u.test(name)) continue;
        const file = path.join(directory, name);
        const rel = relative(root, file);
        const stat = lstatSync(file, { bigint: true });
        if (name === ".git") {
          if (directory !== root || !stat.isDirectory()) throw new Ineligible("nested or linked Git repository");
          if (!verify) recordGit(false);
          continue;
        }
        if (stat.isDirectory()) {
          current.set(rel, { type: "directory", ino: stat.ino });
          const count = current.size;
          visit(file);
          if (cacheDirs.has(file) && current.size === count) current.delete(rel);
        } else if (stat.isSymbolicLink()) {
          const target = path.resolve(directory, readlinkSync(file));
          current.set(rel, { type: "link", target: relative(root, target) });
        } else if (stat.isFile()) {
          if (stat.nlink !== 1n) throw new Ineligible("hard-linked fixture");
          const old = previous.get(rel);
          if (old?.ino === stat.ino && old.modified === stat.mtimeNs && old.changed === stat.ctimeNs) {
            current.set(rel, old);
            continue;
          }
          const bytes = readFileSync(file);
          protect(bytes);
          const blob = putBlob(blobs, bytes);
          current.set(rel, { type: "file", blob, ino: stat.ino, modified: stat.mtimeNs, changed: stat.ctimeNs });
        } else throw new Ineligible("special file");
      }
    };
    visit(root);
    return current;
  }
  return (verify = false, needsGit = false) => {
    const current = image(verify);
    if (needsGit && !priorGit) recordGit(true);
    const start = steps.length;
    const removed = new Map();
    const replaced = [];
    for (const [name, old] of previous) {
      const next = current.get(name);
      if (!next || next.type !== old.type) removed.set(name, old);
      if (next && next.type !== old.type) replaced.push(name);
    }
    for (const [name, row] of current) {
      if (!removed.size) break;
      if (row.type !== "directory" || previous.get(name)?.type === "directory") continue;
      // A renamed directory must move as a unit. Creating its new spelling first collides on case-folding volumes.
      const moved = [...removed].find(([, old]) => old.type === "directory" && old.ino === row.ino);
      if (!moved) continue;
      const [from] = moved;
      steps.push({ op: "move", from, path: name, dir: true });
      for (const [oldName, prior] of removed) {
        if (oldName !== from && !oldName.startsWith(from + "/")) continue;
        const newName = name + oldName.slice(from.length);
        previous.set(newName, prior);
        if (history.has(oldName)) history.set(newName, history.get(oldName));
        removed.delete(oldName);
      }
    }
    // Delete children before replacing their parent by a different kind of entry.
    if (replaced.length) {
      for (const name of [...removed.keys()].reverse()) {
        if (!replaced.some((prefix) => name === prefix || name.startsWith(prefix + "/"))) continue;
        steps.push({ op: "delete", path: name });
        removed.delete(name);
      }
    }
    for (const [name, row] of current) {
      if (row.type === "directory" && previous.get(name)?.type !== "directory") steps.push({ op: "mkdir", path: name });
    }
    for (const [name, row] of current) {
      const old = previous.get(name);
      if (row.type === "directory" || old === row) continue;
      if (row.type === "link") {
        if (row.target !== old?.target) {
          const dir = current.get(row.target)?.type === "directory";
          steps.push({ op: "link", path: name, target: row.target, dir });
        }
        continue;
      }
      const versions = history.get(name) ?? [];
      const stamp = versions.find((v) => v.modified === row.modified)?.stamp ?? versions.length + 1;
      row.stamp = stamp;
      history.set(name, versions);
      const move = [...removed].find(([, prior]) => prior.ino === row.ino && prior.blob === row.blob);
      if (move) {
        removed.delete(move[0]);
        steps.push({ op: "move", from: move[0], path: name, stamp });
      } else if (old?.blob !== row.blob || old?.stamp !== stamp) {
        const restore = versions.some((v) => v.blob === row.blob);
        steps.push({ op: restore ? "restore" : "write", path: name, blob: row.blob, stamp });
      }
      versions.push(row);
    }
    for (const name of [...removed.keys()].reverse()) steps.push({ op: "delete", path: name });
    if (verify && steps.length !== start) throw new Ineligible("fixture changed during build");
    previous = current;
  };
}

/** Reject paths through links before touching disk. Replay creates only internal links, never recursively removes their targets. */
export function apply(root, blobs, step) {
  if (step.op === "git") return restoreGit(root, step, (row) => getBlob(blobs, row.blob, row.path));
  const local = (name) => {
    const file = resolveFile(root, name);
    if (file === root || /(^|\/)\.git(\/|$)/iu.test(name)) throw new Error(`reserved fixture path: ${name}`);
    for (let parent = path.dirname(file); parent !== root; parent = path.dirname(parent)) {
      if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`link ancestor of ${name}`);
    }
    return file;
  };
  const file = local(step.path);
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (step.op === "delete") {
    if (existing?.isDirectory()) fs.rmdirSync(file);
    else fs.unlinkSync(file);
    return;
  }
  if (step.op === "mkdir") return fs.mkdirSync(file);
  if (existing?.isSymbolicLink()) fs.unlinkSync(file);
  if (step.op === "link") {
    if (existing?.isFile()) fs.unlinkSync(file);
    return fs.symlinkSync(resolveFile(root, step.target), file, step.dir ? "dir" : "file");
  }
  if (step.op === "move") {
    const source = local(step.from);
    if (step.dir) {
      if (!lstatSync(source).isDirectory()) throw new Error("move requires a directory");
      return fs.renameSync(source, file);
    }
    if (!lstatSync(source).isFile()) throw new Error("move requires a regular file");
    fs.renameSync(source, file);
  } else if (step.op === "write" || step.op === "restore") fs.writeFileSync(file, getBlob(blobs, step.blob, step.path));
  else throw new Error(`unknown operation: ${step.op}`);
  const time = 1700000000 + step.stamp;
  fs.utimesSync(file, time, time);
}
