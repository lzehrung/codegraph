import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { TestContext } from "vitest";
import { mkTmpDir, tryCreateDirectorySymlink } from "./filesystem.js";

/**
 * The ways a project root can name a directory other than by its real path: a directory link (a junction on Windows, a
 * symbolic link elsewhere), a drive that `subst` maps to the directory, a drive that `subst` maps to the directory's
 * parent (the root is then a directory on the drive), and the directory's 8.3 short path.
 */
export type AliasKind = "junction" | "subst drive" | "subst directory" | "short name";

export const ALIAS_KINDS: readonly AliasKind[] = ["junction", "subst drive", "subst directory", "short name"];

export type RootAlias = { path: string };
export type UnavailableRootAlias = { unavailable: string };

export type RootAliasRegistry = {
  /** An alias of the directory `target`, or the reason this machine cannot make one. */
  tryCreate(kind: AliasKind, target: string): Promise<RootAlias | UnavailableRootAlias>;
  /** An alias of `target`; the test skips, with the reason, where the machine cannot make one. */
  create(kind: AliasKind, target: string, context: Pick<TestContext, "skip">): Promise<string>;
  /** Removes every alias made since the last call. Call it before the directories the aliases name are removed. */
  release(): Promise<void>;
};

/** Drives that this process mapped with `subst` and has not released, which a process exit must still release. */
const mappedDrives = new Set<string>();
let releaseDrivesOnExit = false;

function unmapDrive(letter: string): void {
  try {
    execFileSync("subst", [`${letter}:`, "/D"], { windowsHide: true, stdio: "ignore" });
  } catch {
    // The drive is already gone.
  }
  mappedDrives.delete(letter);
}

function mapDrive(target: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  if (!releaseDrivesOnExit) {
    releaseDrivesOnExit = true;
    process.once("exit", () => {
      for (const letter of [...mappedDrives]) unmapDrive(letter);
    });
  }
  // Another test file or process may take the same letter between the probe and `subst`, which then fails: try the next.
  for (const letter of "ZYXWVUTSRQPONMLKJIHGFE") {
    if (fs.existsSync(`${letter}:\\`)) continue;
    try {
      execFileSync("subst", [`${letter}:`, target], { windowsHide: true, stdio: "ignore" });
    } catch {
      continue;
    }
    mappedDrives.add(letter);
    return letter;
  }
  return undefined;
}

/** `directory` with 8.3 names for every component that has one, or undefined where the volume makes none. */
function shortPathOf(directory: string): string | undefined {
  // The path is read from cmd.exe's command line, where a space needs quoting that Node does not apply.
  if (process.platform !== "win32" || directory.includes(" ")) return undefined;
  const command = `for %I in (${directory}) do @echo %~sI`;
  const shortPath = execFileSync("cmd.exe", ["/d", "/c", command], { encoding: "utf8", windowsHide: true }).trim();
  return shortPath.toLowerCase() === directory.toLowerCase() ? undefined : shortPath;
}

/**
 * Whether this runtime can list `root`. Node.js 22.13 to 22.20 on Windows cannot list the root of a `subst` drive that
 * maps a directory of the system volume: it reads the root as `X:\\` and fails with ENOENT (nodejs/node#58970, fixed by
 * nodejs/node#59847 in Node.js 22.21). The configuration of a root that cannot be listed cannot be hashed, so every
 * update there counts it as changed and lists the project again.
 */
export async function canListRoot(root: string): Promise<boolean> {
  try {
    await fsp.readdir(root);
    return true;
  } catch {
    return false;
  }
}

export function createRootAliasRegistry(): RootAliasRegistry {
  const releases: Array<() => void | Promise<void>> = [];

  async function tryCreate(kind: AliasKind, target: string): Promise<RootAlias | UnavailableRootAlias> {
    if (kind === "junction") {
      const parent = await mkTmpDir("cg-root-alias-");
      const link = path.join(parent, "alias");
      releases.push(async () => {
        // Unlink before anything removes the directory, so that nothing removes the target through the link.
        await fsp.unlink(link).catch(() => undefined);
        await fsp.rm(parent, { recursive: true, force: true });
      });
      if (await tryCreateDirectorySymlink(target, link)) return { path: link };
      return { unavailable: "this account may not create directory links" };
    }
    if (kind === "subst drive" || kind === "subst directory") {
      const letter = mapDrive(kind === "subst drive" ? target : path.dirname(target));
      if (!letter) return { unavailable: "subst maps drives on Windows only, and needs a free drive letter" };
      releases.push(() => unmapDrive(letter));
      if (kind === "subst drive") return { path: `${letter}:\\` };
      return { path: path.join(`${letter}:\\`, path.basename(target)) };
    }
    const shortPath = shortPathOf(target);
    if (!shortPath)
      return { unavailable: "8.3 short names exist on Windows volumes that make them, for paths without spaces" };
    return { path: shortPath };
  }

  return {
    tryCreate,
    async create(kind, target, context) {
      const alias = await tryCreate(kind, target);
      if ("unavailable" in alias) return context.skip(`No ${kind} alias: ${alias.unavailable}.`);
      return alias.path;
    },
    async release() {
      for (const release of releases.splice(0).reverse()) await release();
    },
  };
}
