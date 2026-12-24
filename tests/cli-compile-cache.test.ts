import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  resolveCliCompileCacheDirectory,
  resolveCodegraphUserCacheRoot,
  resolveCodegraphUserStateRoot,
} from "../src/cli/compile-cache.js";
import { mkTmpDirSync } from "./helpers/filesystem.js";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundledCli = path.join(rootDir, "dist", "bin", "cli.js");
const bundledCommands = path.join(rootDir, "dist", "bin", "cli-commands.js");
const bootstrapSource = path.join(rootDir, "src", "cli-bootstrap.ts");

function envWithoutDisableCompileCache(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env, ...overrides };
  // `spawn` stringifies undefined values; delete so the var is truly absent.
  delete env.NODE_DISABLE_COMPILE_CACHE;
  return env;
}

describe("CLI compile cache", () => {
  it("resolves under the per-user codegraph cache, never project .codegraph dirs", () => {
    const win = resolveCodegraphUserCacheRoot(
      { LOCALAPPDATA: String.raw`C:\Users\me\AppData\Local` },
      String.raw`C:\Users\me`,
      "win32",
    );
    expect(win.replaceAll("\\", "/")).toBe("C:/Users/me/AppData/Local/codegraph");

    const linux = resolveCodegraphUserCacheRoot({ XDG_CACHE_HOME: "/var/cache" }, "/home/me", "linux");
    expect(linux.replaceAll("\\", "/")).toBe("/var/cache/codegraph");

    const linuxDefault = resolveCodegraphUserCacheRoot({}, "/home/me", "linux");
    expect(linuxDefault.replaceAll("\\", "/")).toBe("/home/me/.cache/codegraph");

    const windowsStateRoot = resolveCodegraphUserStateRoot(
      { LOCALAPPDATA: String.raw`C:\Users\me\AppData\Local` },
      String.raw`C:\Users\me`,
      "win32",
    );
    expect(windowsStateRoot.replaceAll("\\", "/")).toBe("C:/Users/me/AppData/Local/codegraph");

    const linuxStateRoot = resolveCodegraphUserStateRoot({ XDG_STATE_HOME: "/var/state" }, "/home/me", "linux");
    expect(linuxStateRoot.replaceAll("\\", "/")).toBe("/var/state/codegraph");

    const defaultLinuxStateRoot = resolveCodegraphUserStateRoot({}, "/home/me", "linux");
    expect(defaultLinuxStateRoot.replaceAll("\\", "/")).toBe("/home/me/.local/state/codegraph");

    const compileDir = resolveCliCompileCacheDirectory(
      { LOCALAPPDATA: String.raw`C:\Users\me\AppData\Local` },
      String.raw`C:\Users\me`,
      "win32",
    );
    expect(compileDir.replaceAll("\\", "/")).toBe("C:/Users/me/AppData/Local/codegraph/compile-cache");
    expect(compileDir).not.toContain(".codegraph-cache");
    expect(
      compileDir.includes(`${path.sep}.codegraph${path.sep}`) || compileDir.endsWith(`${path.sep}.codegraph`),
    ).toBe(false);
  });

  it("honors NODE_COMPILE_CACHE override", () => {
    expect(resolveCliCompileCacheDirectory({ NODE_COMPILE_CACHE: "/tmp/custom-cc" }, "/home/me", "linux")).toBe(
      "/tmp/custom-cc",
    );
  });

  it("treats NODE_DISABLE_COMPILE_CACHE as a hard opt-out", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-compile-cache-disabled-"));
    const probe = path.join(dir, "probe.mjs");
    fs.writeFileSync(
      probe,
      `import { enableCliCompileCache } from ${JSON.stringify(pathToFileURL(path.join(rootDir, "dist/cli/compile-cache.js")).href)};
import module from "node:module";
const result = enableCliCompileCache({ NODE_DISABLE_COMPILE_CACHE: "1", NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE });
if (result !== null) {
  console.error("EXPECTED_NULL", JSON.stringify(result));
  process.exit(2);
}
const dirAfter = typeof module.getCompileCacheDir === "function" ? module.getCompileCacheDir() : undefined;
console.log(JSON.stringify({ result, dirAfter: dirAfter ?? null }));
`,
    );
    try {
      const result = spawnSync(process.execPath, [probe], {
        windowsHide: true,
        encoding: "utf8",
        env: { ...process.env, NODE_COMPILE_CACHE: dir, NODE_DISABLE_COMPILE_CACHE: "1" },
      });
      expect(result.status, result.stderr).toBe(0);
      const payload = JSON.parse(result.stdout.trim());
      expect(payload.result).toBeNull();
      // Best-effort: our helper must not arm a cache. If Node already enabled one
      // earlier in this process tree, getCompileCacheDir may still be set.
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enables the compile cache into an isolated directory without throwing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-compile-cache-unit-"));
    const probe = path.join(dir, "probe.mjs");
    fs.writeFileSync(
      probe,
      `import { enableCliCompileCache } from ${JSON.stringify(pathToFileURL(path.join(rootDir, "dist/cli/compile-cache.js")).href)};
const result = enableCliCompileCache({ NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE });
if (!result) {
  console.error("ENABLE_FAILED");
  process.exit(2);
}
console.log(JSON.stringify({ status: result.status, directory: result.directory }));
`,
    );
    try {
      const result = spawnSync(process.execPath, [probe], {
        windowsHide: true,
        encoding: "utf8",
        env: envWithoutDisableCompileCache({ NODE_COMPILE_CACHE: dir }),
      });
      expect(result.status, result.stderr).toBe(0);
      const payload = JSON.parse(result.stdout.trim());
      expect(payload.directory === dir || String(payload.directory).startsWith(`${dir}${path.sep}`)).toBe(true);
      expect([0, 1, 2, 3]).toContain(payload.status);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ships a bootstrap entry that enables compile cache before importing the CLI", async () => {
    const source = await fs.promises.readFile(bootstrapSource, "utf8");
    expect(source).toMatch(/enableCliCompileCache\s*\(/);
    expect(source).toMatch(/await import\(["']\.\/cli\.js["']\)/);
    expect(source.indexOf("enableCliCompileCache")).toBeLessThan(source.indexOf("await import"));
  });

  it("keeps --version behavior when the compile cache directory is deleted", () => {
    expect(fs.existsSync(bundledCli)).toBe(true);
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-compile-cache-run-"));
    try {
      const withCache = spawnSync(process.execPath, [bundledCli, "--version"], {
        windowsHide: true,
        encoding: "utf8",
        env: envWithoutDisableCompileCache({ NODE_COMPILE_CACHE: cacheDir }),
      });
      expect(withCache.status).toBe(0);
      expect(withCache.stdout.trim().length).toBeGreaterThan(0);

      fs.rmSync(cacheDir, { recursive: true, force: true });
      fs.mkdirSync(cacheDir, { recursive: true });

      const afterDelete = spawnSync(process.execPath, [bundledCli, "--version"], {
        windowsHide: true,
        encoding: "utf8",
        env: envWithoutDisableCompileCache({ NODE_COMPILE_CACHE: cacheDir }),
      });
      expect(afterDelete.status).toBe(0);
      expect(afterDelete.stdout).toBe(withCache.stdout);
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});

describe("the default compile cache of the bundled CLI", () => {
  /** Runs `entry` as a user whose cache folder is `userCache` and who set no compile-cache variable. */
  function runAsUser(userCache: string, args: string[], entry = bundledCli) {
    const env = envWithoutDisableCompileCache({ LOCALAPPDATA: userCache, XDG_CACHE_HOME: userCache });
    delete env.NODE_COMPILE_CACHE;
    return spawnSync(process.execPath, [entry, ...args], { windowsHide: true, encoding: "utf8", env });
  }

  /** The path, size and write time of every compile-cache file. */
  function compileCacheFiles(userCache: string) {
    const cacheRoot = path.join(userCache, "codegraph", "compile-cache");
    return fs
      .readdirSync(cacheRoot, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = path.join(entry.parentPath, entry.name);
        const { size, mtimeMs } = fs.statSync(file);
        return { file, size, mtimeMs };
      });
  }

  it("compiles the commands once, and writes only to the user's cache folder", () => {
    const userCache = path.join(mkTmpDirSync("codegraph compile cache "), "user cache");
    const project = mkTmpDirSync("codegraph-compile-cache-project-");
    fs.writeFileSync(path.join(project, "main.ts"), "export const one = 1;\n");
    const args = ["goto", "main.ts::one", "--root", project, "--cache", "off"];

    const first = runAsUser(userCache, args);
    expect(first.status, first.stderr).toBe(0);
    const written = compileCacheFiles(userCache);
    const commandsSize = fs.statSync(bundledCommands).size;
    expect(Math.max(...written.map(({ size }) => size))).toBeGreaterThan(commandsSize / 20);

    const second = runAsUser(userCache, args);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toBe(first.stdout);
    // V8 rejects a cache that does not match, and Node then replaces the file.
    expect(compileCacheFiles(userCache)).toEqual(written);
    expect(fs.readdirSync(project)).toEqual(["main.ts"]);
  });

  it("removes only the folders that Codegraph or Node named: all but eight builds, and the shared ones", () => {
    const userCache = mkTmpDirSync("codegraph-compile-cache-prune-");
    const cacheRoot = path.join(userCache, "codegraph", "compile-cache");
    const outside = mkTmpDirSync("codegraph-compile-cache-outside-");
    fs.writeFileSync(path.join(outside, "keep.txt"), "mine");
    const addFolder = (name: string): string => {
      const folder = path.join(cacheRoot, name);
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, "entry"), name);
      return folder;
    };

    const builds = Array.from({ length: 8 }, (_unused, index) => `build-00000000000${index}-1-v24.0.0`);
    for (const [index, name] of builds.entries()) {
      const folder = addFolder(name);
      fs.symlinkSync(outside, path.join(folder, "linked"), "junction");
      const createdAt = new Date(Date.UTC(2026, 0, index + 1));
      fs.utimesSync(folder, createdAt, createdAt);
    }
    // As Node names them on Windows and, with the user id, on POSIX.
    addFolder("v24.0.0-x64-0123abcd");
    addFolder("v22.23.0-arm64-0123abcd-1000");

    const foreign = ["user-notes", "build-notes", "v24.0.0-x64-notes", "build-000000000000-1-v24.0.0 copy"];
    for (const name of foreign) addFolder(name);
    const files = ["notes.txt", "v24.0.0-x64-00000001"];
    for (const name of files) fs.writeFileSync(path.join(cacheRoot, name), "mine");
    const links = ["build-ffffffffffff-1-v24.0.0", "v24.0.0-x64-00000002"];
    for (const name of links) fs.symlinkSync(outside, path.join(cacheRoot, name), "junction");

    expect(runAsUser(userCache, ["--version"]).status).toBe(0);

    const left = fs.readdirSync(cacheRoot);
    const current = left.filter((name) => ![...builds, ...foreign, ...files, ...links].includes(name));
    expect(current).toEqual([expect.stringMatching(/^build-[0-9a-f]{12}-/)]);
    expect(left.sort()).toEqual([...builds.slice(1), ...foreign, ...files, ...links, ...current].sort());
    for (const name of foreign) expect(fs.readdirSync(path.join(cacheRoot, name))).toEqual(["entry"]);
    for (const name of links) expect(fs.lstatSync(path.join(cacheRoot, name)).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("mine");
  });

  it("gives each install its own folder, also under a path with spaces", () => {
    const parent = mkTmpDirSync("codegraph two installs ");
    const userCache = path.join(parent, "user cache");
    for (const name of ["install one", "install two"]) {
      const install = path.join(parent, name);
      fs.cpSync(path.dirname(bundledCli), path.join(install, "dist", "bin"), { recursive: true });
      fs.copyFileSync(path.join(rootDir, "package.json"), path.join(install, "package.json"));
      const result = runAsUser(userCache, ["--version"], path.join(install, "dist", "bin", "cli.js"));
      expect(result.status, result.stderr).toBe(0);
    }
    expect(fs.readdirSync(path.join(userCache, "codegraph", "compile-cache"))).toHaveLength(2);
  });

  /** A project and a user cache folder of their own, and a command that loads the compiled commands. */
  function cachedCommand() {
    const userCache = mkTmpDirSync("codegraph-compile-cache-user-");
    const project = mkTmpDirSync("codegraph-compile-cache-project-");
    fs.writeFileSync(path.join(project, "main.ts"), "export const one = 1;\n");
    return { userCache, args: ["goto", "main.ts::one", "--root", project, "--cache", "off"] };
  }

  const answerOf = ({ status, stdout, stderr }: SpawnSyncReturns<string>) => ({ status, stdout, stderr });

  it.each([
    ["cut in half", (bytes: Buffer) => bytes.subarray(0, bytes.length >> 1)],
    ["overwritten", (bytes: Buffer) => Buffer.alloc(bytes.length, 0x5a)],
  ])("answers the same over compile-cache files that were %s", (_how, damage) => {
    const { userCache, args } = cachedCommand();
    const first = runAsUser(userCache, args);
    expect(first.status, first.stderr).toBe(0);
    const written = compileCacheFiles(userCache);
    expect(written.length).toBeGreaterThan(0);
    for (const { file } of written) fs.writeFileSync(file, damage(fs.readFileSync(file)));

    expect(answerOf(runAsUser(userCache, args))).toEqual(answerOf(first));
  });

  it("lets two first runs write one cache at once", async () => {
    const { userCache, args } = cachedCommand();
    const expected = answerOf(runAsUser(mkTmpDirSync("codegraph-compile-cache-alone-"), args));
    const env = envWithoutDisableCompileCache({ LOCALAPPDATA: userCache, XDG_CACHE_HOME: userCache });
    delete env.NODE_COMPILE_CACHE;
    const start = async () => {
      const child = spawn(process.execPath, [bundledCli, ...args], { windowsHide: true, env });
      const [stdout, stderr, [status]] = await Promise.all([
        text(child.stdout),
        text(child.stderr),
        once(child, "close"),
      ]);
      return { status, stdout, stderr };
    };

    expect(await Promise.all([start(), start()])).toEqual([expected, expected]);
    expect(fs.readdirSync(path.join(userCache, "codegraph", "compile-cache"))).toHaveLength(1);
  });

  it("starts another folder when an upgrade replaces the bundle at the same path", () => {
    const parent = mkTmpDirSync("codegraph-compile-cache-upgrade-");
    const userCache = path.join(parent, "user cache");
    const entry = path.join(parent, "dist", "bin", "cli.js");
    const commands = path.join(parent, "dist", "bin", "cli-commands.js");
    fs.cpSync(path.dirname(bundledCli), path.dirname(entry), { recursive: true });
    fs.copyFileSync(path.join(rootDir, "package.json"), path.join(parent, "package.json"));
    const commandsId = (): string => createHash("sha256").update(fs.readFileSync(commands)).digest("hex").slice(0, 12);
    const first = runAsUser(userCache, ["--version"], entry);
    expect(first.status, first.stderr).toBe(0);

    // As the bundler writes a release: other commands, and the startup file carries their hash.
    const firstId = commandsId();
    const startup = fs.readFileSync(entry, "utf8");
    expect(startup).toContain(firstId);
    fs.appendFileSync(commands, "// next release\n");
    fs.writeFileSync(entry, startup.replaceAll(firstId, commandsId()));

    expect(answerOf(runAsUser(userCache, ["--version"], entry))).toEqual(answerOf(first));
    const folders = fs.readdirSync(path.join(userCache, "codegraph", "compile-cache"));
    expect(folders.map((name) => name.split("-")[1]).sort()).toEqual([firstId, commandsId()].sort());
  });

  it("answers without a cache when its folder cannot be created or written", () => {
    const parent = mkTmpDirSync("codegraph-compile-cache-readonly-");
    const expected = runAsUser(path.join(parent, "writable"), ["--version"]);
    const blocked = path.join(parent, "file");
    fs.writeFileSync(blocked, "not a directory");
    const readOnly = path.join(parent, "read-only");
    fs.mkdirSync(readOnly);
    fs.chmodSync(readOnly, 0o555);

    for (const userCache of [blocked, readOnly]) {
      const result = runAsUser(userCache, ["--version"]);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(expected.stdout);
      expect(result.stderr).toBe(expected.stderr);
    }
  });
});
