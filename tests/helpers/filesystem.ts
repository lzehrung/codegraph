import { execFile } from "node:child_process";
import fs, { constants as fsConstants } from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const temporaryDirectories = new Set<string>();

/**
 * Creates a temporary directory that is deleted when the test file ends, so a test needs no cleanup code. Every test
 * that needs a temporary directory uses this function or `mkTmpDirSync`. `parent` defaults to the directory of the
 * current Vitest run (see `tests/setup/temp-root.ts`).
 */
export async function mkTmpDir(prefix: string, parent = os.tmpdir()): Promise<string> {
  const directory = await fsp.mkdtemp(path.join(parent, prefix));
  temporaryDirectories.add(directory);
  return directory;
}

/** The synchronous form of `mkTmpDir`. */
export function mkTmpDirSync(prefix: string, parent = os.tmpdir()): string {
  const directory = fs.mkdtempSync(path.join(parent, prefix));
  temporaryDirectories.add(directory);
  return directory;
}

/**
 * Deletes the directories of this test file. `tests/setup/temp-dirs.ts` calls it after each file. It is synchronous
 * so that fake timers cannot stop the retries. A directory that another process still holds open stays until the
 * run directory is deleted.
 */
export function removeTmpDirs(): void {
  for (const directory of temporaryDirectories) {
    try {
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // The end of the run deletes it.
    }
  }
  temporaryDirectories.clear();
}

/**
 * Runs `run` with the process umask set to `mask` and restores the previous umask afterwards, so a test of the mode a
 * file is created with does not depend on the umask of the machine that runs it. The umask belongs to the process: this
 * needs a forked test worker (the default pool), and no other test in the same process may create files meanwhile.
 */
export async function withUmask<T>(mask: number, run: () => Promise<T>): Promise<T> {
  const previous = process.umask(mask);
  try {
    return await run();
  } finally {
    process.umask(previous);
  }
}

/**
 * Creates a FIFO at `fifoPath`. Resolves to false where there is no FIFO to make (Windows, or no `mkfifo` tool), so a
 * test can return early instead of failing for the machine it runs on.
 */
export async function tryCreateFifo(fifoPath: string): Promise<boolean> {
  if (process.platform === "win32") return false;
  try {
    await execFileAsync("mkfifo", [fifoPath], { windowsHide: true });
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Opens the read end of a FIFO without waiting for a writer, so a test can then open the write end, which would
 * block until there is a reader. Nothing drains the FIFO while it is written, so a test writes less than its capacity
 * (a few KiB) and reads the content back afterwards.
 */
export async function openFifoForReading(fifoPath: string): Promise<FileHandle> {
  return await fsp.open(fifoPath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
}

export type TempRootRegistry = {
  create(prefix: string): Promise<string>;
  cleanup(): Promise<void>;
};

export function createTempRootRegistry(): TempRootRegistry {
  const roots = new Set<string>();
  return {
    async create(prefix: string): Promise<string> {
      const root = await mkTmpDir(prefix);
      roots.add(root);
      return root;
    },
    async cleanup(): Promise<void> {
      const pending = [...roots];
      roots.clear();
      await Promise.all(
        pending.map(
          async (root) =>
            await fsp
              .rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
              .catch(() => undefined),
        ),
      );
    },
  };
}

const defaultFixtureCopyExcludes: Record<string, true> = {
  ".codegraph": true,
  ".codegraph-cache": true,
};

export type CopyFixtureSubsetOptions = {
  subset?: readonly string[];
  additionalExcludedNames?: readonly string[];
};

export type WithCopiedFixtureOptions = CopyFixtureSubsetOptions & {
  prefix?: string;
};

function normalizeFixtureSubsetPath(relativePath: string): string {
  const normalized = path.normalize(relativePath);
  if (path.isAbsolute(relativePath) || normalized === ".." || normalized.startsWith(`..${path.sep}`)) {
    throw new Error(`Fixture subset path must stay inside the fixture root: ${relativePath}`);
  }
  return normalized;
}

export async function copyFixtureSubset(
  sourceRoot: string,
  destinationRoot: string,
  options: CopyFixtureSubsetOptions = {},
): Promise<void> {
  const resolvedSourceRoot = path.resolve(sourceRoot);
  const excludedNames = new Set(Object.keys(defaultFixtureCopyExcludes));
  for (const name of options.additionalExcludedNames ?? []) excludedNames.add(name);

  const shouldCopy = (sourcePath: string): boolean => {
    const relativePath = path.relative(resolvedSourceRoot, sourcePath);
    if (!relativePath) return true;
    return !relativePath.split(path.sep).some((segment) => excludedNames.has(segment));
  };

  const subset = options.subset ?? ["."];
  for (const relativePath of subset) {
    const normalized = normalizeFixtureSubsetPath(relativePath);
    const sourcePath = path.join(resolvedSourceRoot, normalized);
    const destinationPath = path.join(destinationRoot, normalized);
    await fsp.mkdir(path.dirname(destinationPath), { recursive: true });
    await fsp.cp(sourcePath, destinationPath, {
      recursive: true,
      filter: shouldCopy,
    });
  }
}

export async function withCopiedFixture<T>(
  sourceRoot: string,
  action: (fixtureRoot: string) => T | Promise<T>,
  options: WithCopiedFixtureOptions = {},
): Promise<T> {
  const fixtureRoot = await mkTmpDir(options.prefix ?? "codegraph-fixture-");
  try {
    await copyFixtureSubset(sourceRoot, fixtureRoot, options);
    return await action(fixtureRoot);
  } finally {
    if (process.env.CODEGRAPH_KEEP_FIXTURE_TEMP === "1") {
      console.error(`Retained fixture copy: ${fixtureRoot}`);
    } else {
      await fsp.rm(fixtureRoot, { recursive: true, force: true });
    }
  }
}

export function readOnlySamplePath(...relativePath: string[]): string {
  return path.resolve(process.cwd(), "tests", "samples", ...relativePath);
}

export function isSymlinkUnavailable(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "EPERM" || error.code === "EACCES" || error.code === "ENOTSUP")
  );
}

export type TempProjectFile = {
  path: string;
  contents: string;
};

export async function createTempProjectRoot(prefix: string, files?: readonly TempProjectFile[]): Promise<string> {
  const root = await mkTmpDir(prefix);
  if (!files) return root;
  for (const file of files) {
    const filePath = path.join(root, file.path);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(filePath, file.contents, "utf8");
  }
  return root;
}

export async function createTwoCommitCycleProject(
  prefix: string,
  runGitCommand: (root: string, args: string[]) => string,
): Promise<string> {
  const root = await createTempProjectRoot(prefix, [
    {
      path: path.join("src", "a.ts"),
      contents: "import { b } from './b'; export function a() { return b(); }\n",
    },
    {
      path: path.join("src", "b.ts"),
      contents: "export function b() { return 1; }\n",
    },
  ]);
  runGitCommand(root, ["init"]);
  runGitCommand(root, ["add", "."]);
  runGitCommand(root, ["commit", "-m", "base"]);
  await fsp.writeFile(
    path.join(root, "src", "b.ts"),
    "import { a } from './a'; export function b() { return a(); }\n",
    "utf8",
  );
  runGitCommand(root, ["add", "."]);
  runGitCommand(root, ["commit", "-m", "head"]);
  return root;
}

export type TempArtifactOutput = {
  root: string;
  outDir: string;
};

export async function createArtifactOutputWithStaleFile(options: {
  prefix: string;
  outDirName: string;
  staleFileName: string;
  staleContents: string;
}): Promise<TempArtifactOutput> {
  const root = await mkTmpDir(options.prefix);
  const outDir = path.join(root, options.outDirName);
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.writeFile(path.join(root, "auth.ts"), "export const ok = 1;\n", "utf8");
  await fsp.writeFile(path.join(outDir, options.staleFileName), options.staleContents, "utf8");
  return { root, outDir };
}

export async function tryCreateDirectorySymlink(target: string, linkPath: string): Promise<boolean> {
  try {
    await fsp.symlink(target, linkPath, "junction");
    return true;
  } catch (error) {
    if (isSymlinkUnavailable(error)) return false;
    throw error;
  }
}

/** Creates a symbolic link to a file. Resolves to false where links cannot be made (Windows without the privilege). */
export async function tryCreateFileSymlink(target: string, linkPath: string): Promise<boolean> {
  try {
    await fsp.symlink(target, linkPath, "file");
    return true;
  } catch (error) {
    if (isSymlinkUnavailable(error)) return false;
    throw error;
  }
}

export type TempLinkedRoot = {
  realRoot: string;
  parent: string;
  linkedRoot: string;
};

export async function createLinkedTempRoot(options: {
  realRootPrefix: string;
  parentPrefix: string;
  linkName: string;
}): Promise<TempLinkedRoot | undefined> {
  const realRoot = await mkTmpDir(options.realRootPrefix);
  const parent = await mkTmpDir(options.parentPrefix);
  const linkedRoot = path.join(parent, options.linkName);
  const symlinkCreated = await tryCreateDirectorySymlink(realRoot, linkedRoot);
  if (!symlinkCreated) {
    await Promise.all([
      fsp.rm(realRoot, { recursive: true, force: true }),
      fsp.rm(parent, { recursive: true, force: true }),
    ]);
    return undefined;
  }
  return { realRoot, parent, linkedRoot };
}

export function normalizeTestPath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

/** Whether `root` is on a file system that finds a file under another spelling of its name. */
export async function fileSystemIgnoresCase(root: string): Promise<boolean> {
  const probe = path.join(root, "CaseProbe.tmp");
  await fsp.writeFile(probe, "");
  try {
    await fsp.access(path.join(root, "caseprobe.tmp"));
    return true;
  } catch {
    return false;
  } finally {
    await fsp.rm(probe, { force: true });
  }
}
