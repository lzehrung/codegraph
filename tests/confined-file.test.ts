import { execFile } from "node:child_process";
import type { BigIntStats, Stats } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import { assertWritableDirectoryRealPathWithinRoot } from "../src/mcp/security.js";
import {
  assertRealPathCandidatesWithinRoot,
  assertRealPathCandidateWithinRoot,
  differingIdentityFields,
  findNearestExistingPath,
  openConfinedReadableFile,
  OutsideProjectRootError,
  resolveReadableFile,
  sameFileIdentity,
  setAfterConfinedPathVerifiedForTests,
  windowsPathStatDevIsUnreliable,
} from "../src/util/confined-file.js";
import { isMissingPathError } from "../src/util/errors.js";
import { createTempProjectRoot, isSymlinkUnavailable } from "./helpers/filesystem.js";

const execFileAsync = promisify(execFile);

async function windowsShortPath(filePath: string): Promise<string | null> {
  if (filePath.includes(" ")) return null;
  const command = `for %I in (${filePath}) do @echo %~sI`;
  const { stdout } = await execFileAsync("cmd.exe", ["/d", "/c", command], { windowsHide: true });
  const shortPath = stdout.trim();
  return shortPath === filePath ? null : shortPath;
}

describe("confined readable files", () => {
  it.runIf(process.platform === "win32")(
    "accepts an in-root file addressed through its Windows short path and rejects an outside file",
    async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-confined-file-root-"));
      const outsideRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-confined-file-outside-"));
      const insideFile = path.join(root, "source.ts");
      const outsideFile = path.join(outsideRoot, "outside.ts");
      await fsp.writeFile(insideFile, "export const inside = true;\n", "utf8");
      await fsp.writeFile(outsideFile, "export const outside = true;\n", "utf8");

      try {
        const shortFile = await windowsShortPath(insideFile);
        if (!shortFile) return;

        const realRoot = await fsp.realpath(root);
        const resolved = await resolveReadableFile(realRoot, root, shortFile);

        expect(resolved.realPath).toBe(await fsp.realpath(insideFile));
        expect(resolved.displayPath).toBe("source.ts");
        await expect(resolveReadableFile(realRoot, root, outsideFile)).rejects.toThrow(/outside project root/);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
        await fsp.rm(outsideRoot, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "accepts a long in-root file when the canonical root uses its Windows short path",
    async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-confined-file-short-root-"));
      const insideFile = path.join(root, "source.ts");
      await fsp.writeFile(insideFile, "export const inside = true;\n", "utf8");

      try {
        const shortRoot = await windowsShortPath(root);
        if (!shortRoot) return;

        const resolved = await resolveReadableFile(shortRoot, root, insideFile);

        expect(resolved.realPath).toBe(await fsp.realpath(insideFile));
        expect(resolved.displayPath).toBe("source.ts");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("many candidate files at once", () => {
  async function linkedRoot(): Promise<{ root: string; outside: string; check(...files: string[]): Promise<void> }> {
    const outside = await createTempProjectRoot("codegraph-confined-many-outside-", [{ path: "out.ts", contents: "" }]);
    const root = await createTempProjectRoot("codegraph-confined-many-", [
      { path: "src/a.ts", contents: "" },
      { path: "src/b.ts", contents: "" },
      { path: "c.ts", contents: "" },
    ]);
    await fsp.symlink(path.join(root, "src"), path.join(root, "inside"), "junction");
    await fsp.symlink(outside, path.join(root, "escape"), "junction");
    const realRoot = await fsp.realpath(root);
    const check = async (...files: string[]): Promise<void> =>
      await assertRealPathCandidatesWithinRoot(
        realRoot,
        files.map((file) => path.join(root, file)),
        "File",
      );
    return { root, outside, check };
  }

  it("accepts files inside the root, through links that stay inside, and missing ones", async () => {
    const { check } = await linkedRoot();
    await expect(check("src/a.ts", "inside/a.ts", "inside", "src/gone.ts", "gone/a.ts")).resolves.toBeUndefined();
  });

  it.each(["escape/out.ts", "escape/gone.ts", "escape", "../out.ts"])(
    "rejects %s among accepted files",
    async (file) => {
      const { check } = await linkedRoot();
      await expect(check("src/a.ts", file, "c.ts")).rejects.toThrow(/File is outside project root/);
    },
  );

  it("rejects a file link that leads outside the root", async () => {
    const { root, outside, check } = await linkedRoot();
    try {
      await fsp.symlink(path.join(outside, "out.ts"), path.join(root, "src", "link.ts"), "file");
    } catch (error) {
      if (isSymlinkUnavailable(error)) return;
      throw error;
    }
    await expect(check("src/a.ts", "src/link.ts")).rejects.toThrow(/File is outside project root/);
  });

  it("resolves one real path for each directory", async () => {
    const { check } = await linkedRoot();
    const realpath = vi.spyOn(fsp, "realpath");
    try {
      await check("src/a.ts", "src/b.ts", "c.ts");
      expect(realpath).toHaveBeenCalledTimes(2);
    } finally {
      realpath.mockRestore();
    }
  });

  it("decides as the single-file check does for other spellings of the root and the file", async () => {
    const parent = await createTempProjectRoot("codegraph-confined-spelling-", [
      { path: "Project-Root-Folder/Source-Folder/a.ts", contents: "" },
      { path: "Project-Root-Folder-Sibling/b.ts", contents: "" },
    ]);
    const root = await fsp.realpath(path.join(parent, "Project-Root-Folder"));
    const inside = path.join(root, "Source-Folder", "a.ts");
    const sibling = path.join(`${root}-Sibling`, "b.ts");
    const slashed = (filePath: string): string => filePath.replaceAll("\\", "/");
    type Case = { spelling: string; root: string; file: string; expected?: "accepted" | "rejected" };
    const cases: Case[] = [
      { spelling: "as listed", root, file: inside, expected: "accepted" },
      { spelling: "slashes", root: slashed(root), file: slashed(inside), expected: "accepted" },
      { spelling: "sibling", root, file: sibling, expected: "rejected" },
      { spelling: "sibling with slashes", root: slashed(root), file: slashed(sibling), expected: "rejected" },
      { spelling: "missing in the sibling", root, file: path.join(`${root}-Sibling`, "gone.ts"), expected: "rejected" },
      { spelling: "upper-case file", root, file: inside.toUpperCase() },
      { spelling: "upper-case root", root: root.toUpperCase(), file: inside },
      { spelling: "upper-case sibling", root, file: sibling.toUpperCase(), expected: "rejected" },
      { spelling: "root with a separator", root: `${root}${path.sep}`, file: inside, expected: "accepted" },
      {
        spelling: "root with a separator, sibling",
        root: `${root}${path.sep}`,
        file: sibling,
        expected: "rejected",
      },
      { spelling: "directory with a separator", root, file: `${path.dirname(inside)}${path.sep}` },
      { spelling: "file with a separator", root, file: `${inside}${path.sep}` },
    ];
    if (process.platform === "win32") {
      const device = (filePath: string): string => `\\\\?\\${filePath}`;
      const share = (filePath: string): string => `\\\\localhost\\${filePath[0]}$${filePath.slice(2)}`;
      for (const [name, spell] of [
        ["device", device],
        ["UNC", share],
      ] as const) {
        cases.push(
          { spelling: `${name} file`, root, file: spell(inside) },
          { spelling: `${name} sibling`, root, file: spell(sibling), expected: "rejected" },
          { spelling: `${name} root`, root: spell(root), file: inside },
          { spelling: `${name} root and file`, root: spell(root), file: spell(inside) },
        );
      }
      // A volume can be set to make no 8.3 names.
      const shortInside = await windowsShortPath(inside);
      const shortSibling = await windowsShortPath(sibling);
      const shortRoot = await windowsShortPath(root);
      if (shortInside && shortSibling && shortRoot) {
        cases.push(
          { spelling: "8.3 file", root, file: shortInside },
          { spelling: "8.3 sibling", root, file: shortSibling, expected: "rejected" },
          { spelling: "8.3 root", root: shortRoot, file: inside },
          { spelling: "8.3 root and file", root: shortRoot, file: shortInside },
        );
      }
    }

    const decision = async (check: Promise<unknown>): Promise<string> => {
      try {
        await check;
        return "accepted";
      } catch (error) {
        // Only the batch passes a missing file itself; the callers of the single check do.
        if (isMissingPathError(error)) return "accepted";
        return error instanceof OutsideProjectRootError ? "rejected" : String(error);
      }
    };
    for (const { spelling, root: caseRoot, file, expected } of cases) {
      const single = await decision(assertRealPathCandidateWithinRoot(caseRoot, file, "File"));
      // The accepted file comes first, so a wrong answer for the other one cannot hide behind it.
      const batch = await decision(assertRealPathCandidatesWithinRoot(caseRoot, [file], "File"));
      expect({ spelling, batch }).toEqual({ spelling, batch: single });
      if (expected) expect({ spelling, batch }).toEqual({ spelling, batch: expected });
    }
  });
});

describe("paths below a regular file", () => {
  function notADirectory(target: string): NodeJS.ErrnoException {
    return Object.assign(new Error(`ENOTDIR: not a directory, stat '${target}'`), { code: "ENOTDIR" });
  }

  it("treats a missing child of a regular file as missing and returns the file as nearest existing path", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-confined-notdir-"));
    const file = path.join(root, "README.md");
    await fsp.writeFile(file, "readme\n", "utf8");
    try {
      await expect(findNearestExistingPath(path.join(file, "out", "deeper"))).resolves.toBe(file);

      const realRoot = await fsp.realpath(root);
      const resolved = await assertWritableDirectoryRealPathWithinRoot(realRoot, root, "README.md/out", "Output");
      expect(resolved).toBe(path.join(realRoot, "README.md", "out").replace(/\\/g, "/"));
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("treats ENOTDIR from stat like ENOENT on every platform", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-confined-notdir-stat-"));
    const file = path.join(root, "README.md");
    await fsp.writeFile(file, "readme\n", "utf8");
    const originalStat = fsp.stat.bind(fsp);
    const statSpy = vi.spyOn(fsp, "stat").mockImplementation(((target: Parameters<typeof fsp.stat>[0], ...rest: []) => {
      if (typeof target === "string" && target.startsWith(file + path.sep))
        return Promise.reject(notADirectory(target));
      return originalStat(target, ...rest);
    }) as typeof fsp.stat);
    try {
      await expect(findNearestExistingPath(path.join(file, "out"))).resolves.toBe(file);
    } finally {
      statSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("still reports the outside-root reason for a symlinked file ancestor", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-confined-notdir-link-"));
    const outsideRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-confined-notdir-outside-"));
    const outsideFile = path.join(outsideRoot, "outside.txt");
    await fsp.writeFile(outsideFile, "outside\n", "utf8");
    try {
      try {
        await fsp.symlink(outsideFile, path.join(root, "link"), "file");
      } catch {
        return; // symlink creation is not permitted on this host
      }
      const realRoot = await fsp.realpath(root);
      await expect(assertWritableDirectoryRealPathWithinRoot(realRoot, root, "link/x", "Output")).rejects.toThrow(
        /outside project root/,
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
      await fsp.rm(outsideRoot, { recursive: true, force: true });
    }
  });
});

describe("file identity of a confined open", () => {
  // The values a ReFS volume reported on a CI runner for one sample file.
  const original = { dev: 3322854082n, ino: 3458764513820550915n, birthtimeNs: 1796231444947230700n };

  afterEach(() => {
    setAfterConfinedPathVerifiedForTests(undefined);
    vi.restoreAllMocks();
  });

  describe("windowsPathStatDevIsUnreliable", () => {
    it.each([
      { platform: "win32", libuv: "1.49.0", unreliable: true },
      { platform: "win32", libuv: "1.49.2", unreliable: true },
      { platform: "win32", libuv: "1.50.0", unreliable: true },
      { platform: "win32", libuv: "1.46.0", unreliable: false },
      { platform: "win32", libuv: "1.48.0", unreliable: false },
      { platform: "win32", libuv: "1.51.0", unreliable: false },
      { platform: "win32", libuv: "1.52.1", unreliable: false },
      { platform: "win32", libuv: "2.0.0", unreliable: false },
      { platform: "win32", libuv: "unknown", unreliable: false },
      { platform: "win32", libuv: undefined, unreliable: false },
      { platform: "linux", libuv: "1.49.2", unreliable: false },
      { platform: "darwin", libuv: "1.50.0", unreliable: false },
    ] as const)("$platform with libuv $libuv: unreliable is $unreliable", ({ platform, libuv, unreliable }) => {
      expect(windowsPathStatDevIsUnreliable(platform, libuv)).toBe(unreliable);
    });
  });

  describe("differingIdentityFields", () => {
    it("accepts the same file", () => {
      expect(differingIdentityFields(original, { ...original }, false)).toEqual([]);
      expect(differingIdentityFields(original, { ...original }, true)).toEqual([]);
    });

    it("names each field that changed", () => {
      expect(differingIdentityFields(original, { ...original, ino: original.ino + 1n }, false)).toEqual(["ino"]);
      expect(differingIdentityFields(original, { ...original, birthtimeNs: original.birthtimeNs + 1n }, false)).toEqual(
        ["birthtimeNs"],
      );
      expect(differingIdentityFields(original, { ...original, dev: original.dev + 1n }, false)).toEqual(["dev"]);
      expect(differingIdentityFields(original, { dev: 7n, ino: 8n, birthtimeNs: 9n }, false)).toEqual([
        "ino",
        "birthtimeNs",
        "dev",
      ]);
    });

    it("treats a device that either side does not expose as unknown but still compares the rest", () => {
      expect(differingIdentityFields({ ...original, dev: 0n }, original, false)).toEqual([]);
      expect(differingIdentityFields(original, { ...original, dev: 0n }, false)).toEqual([]);
      expect(differingIdentityFields({ ...original, dev: 0n }, { ...original, ino: 1n }, false)).toEqual(["ino"]);
    });

    describe("when libuv reads the path-based device from the wrong field", () => {
      // Measured on a ReFS volume with Node 22.16.0: stat and lstat reported dev 1795 for files whose
      // descriptor reported the volume serial. ino and birthtimeNs matched.
      const reportedByPathStat = { ...original, dev: 1795n };

      it("does not reject the same file over the device", () => {
        expect(differingIdentityFields(reportedByPathStat, original, true)).toEqual([]);
      });

      it("still rejects another file", () => {
        const otherFile = { ...original, ino: original.ino + 4096n };
        expect(differingIdentityFields(reportedByPathStat, otherFile, true)).toEqual(["ino"]);
        const recreated = { ...original, birthtimeNs: original.birthtimeNs + 100n };
        expect(differingIdentityFields(reportedByPathStat, recreated, true)).toEqual(["birthtimeNs"]);
      });

      it("rejects the same mismatch when the runtime reports the device correctly", () => {
        expect(differingIdentityFields(reportedByPathStat, original, false)).toEqual(["dev"]);
      });
    });
  });

  describe("sameFileIdentity", () => {
    const afterOpen = [
      { name: "the same file", file: { ...original } },
      { name: "another inode", file: { ...original, ino: original.ino + 1n } },
      { name: "another creation time", file: { ...original, birthtimeNs: original.birthtimeNs + 1n } },
      { name: "another device", file: { ...original, dev: original.dev + 1n } },
      { name: "no device", file: { ...original, dev: 0n } },
      { name: "the device of a misreading path-based stat", file: { ...original, dev: 1795n } },
    ];

    it.each(afterOpen)("agrees with the differing fields for $name", ({ file }) => {
      for (const pathStatDevIsUnreliable of [false, true]) {
        expect(sameFileIdentity(original, file, pathStatDevIsUnreliable)).toBe(
          !differingIdentityFields(original, file, pathStatDevIsUnreliable).length,
        );
      }
    });

    it("accepts the same file and rejects another one", () => {
      expect(sameFileIdentity(original, { ...original }, false)).toBe(true);
      expect(sameFileIdentity(original, { ...original, ino: original.ino + 1n }, false)).toBe(false);
      expect(sameFileIdentity(original, { ...original, birthtimeNs: original.birthtimeNs + 1n }, false)).toBe(false);
      expect(sameFileIdentity(original, { ...original, dev: original.dev + 1n }, false)).toBe(false);
    });

    it("skips only the device of a misreading path-based stat", () => {
      const reportedByPathStat = { ...original, dev: 1795n };
      expect(sameFileIdentity(reportedByPathStat, original, true)).toBe(true);
      expect(sameFileIdentity(reportedByPathStat, original, false)).toBe(false);
      expect(sameFileIdentity(reportedByPathStat, { ...original, ino: original.ino + 1n }, true)).toBe(false);
      expect(sameFileIdentity(reportedByPathStat, { ...original, birthtimeNs: original.birthtimeNs + 1n }, true)).toBe(
        false,
      );
    });
  });

  describe("openConfinedReadableFile", () => {
    async function withRoot(run: (root: string, realRoot: string) => Promise<void>): Promise<void> {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-confined-identity-"));
      try {
        await run(root, await fsp.realpath(root));
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    }

    it("opens an unchanged file and reads through the returned handle", async () => {
      await withRoot(async (root, realRoot) => {
        await fsp.writeFile(path.join(root, "source.ts"), "export const inside = true;\n", "utf8");

        const opened = await openConfinedReadableFile(realRoot, root, "source.ts");
        try {
          expect(opened.displayPath).toBe("source.ts");
          expect(opened.size).toBe(Buffer.byteLength("export const inside = true;\n"));
          expect((await opened.handle.readFile()).toString("utf8")).toBe("export const inside = true;\n");
        } finally {
          await opened.handle.close();
        }
      });
    });

    it("rejects a file swapped for another one after verification and names the identities that differ", async () => {
      await withRoot(async (root, realRoot) => {
        const victim = path.join(root, "victim.txt");
        const other = path.join(root, "other.txt");
        await fsp.writeFile(victim, "inside\n", "utf8");
        await fsp.writeFile(other, "other\n", "utf8");
        const victimStat = await fsp.stat(victim, { bigint: true });
        const otherStat = await fsp.stat(other, { bigint: true });
        // The hook receives the resolved path; on Windows runners the temp directory is an 8.3 short-name alias
        // (C:\Users\RUNNER~1) of the long path, so compare against the real root's spelling.
        const realVictim = path.join(realRoot, "victim.txt");
        setAfterConfinedPathVerifiedForTests(async (realPath) => {
          if (path.resolve(realPath) !== path.resolve(realVictim)) return;
          await fsp.unlink(victim);
          await fsp.link(other, victim);
        });

        const pattern = new RegExp(
          `File changed between verification and open: .*victim\\.txt \\(possible path confinement race; ` +
            `ino(, birthtimeNs)? changed: stat \\{dev=\\d+ ino=${victimStat.ino} birthtimeNs=\\d+\\} vs ` +
            `fstat \\{dev=\\d+ ino=${otherStat.ino} birthtimeNs=\\d+\\}\\)`,
        );
        await expect(openConfinedReadableFile(realRoot, root, "victim.txt")).rejects.toThrow(pattern);
      });
    });

    // The path-based device a libuv with the field mix-up reports for a ReFS file, which never equals the descriptor's.
    it("applies the device rule of this runtime to a path-based device that differs from the descriptor's", async () => {
      await withRoot(async (root, realRoot) => {
        const file = path.join(root, "source.ts");
        await fsp.writeFile(file, "export const inside = true;\n", "utf8");
        const probe = await fsp.open(file, "r");
        const descriptorDev = (await probe.stat({ bigint: true })).dev;
        await probe.close();
        if (descriptorDev === 0n) return; // this volume reports no device for a descriptor, so there is nothing to compare

        const pathStatDev = descriptorDev + 1n;
        const originalStat = fsp.stat.bind(fsp);
        const originalLstat = fsp.lstat.bind(fsp);
        // The open stats both the requested spelling and the resolved one, which differ when the temp directory
        // is an 8.3 short-name alias on Windows.
        const fileSpellings = new Set([path.resolve(file), path.resolve(realRoot, "source.ts")]);
        const reportsPathStatDev = (target: unknown, options: unknown): boolean =>
          typeof target === "string" &&
          fileSpellings.has(path.resolve(target)) &&
          typeof options === "object" &&
          options !== null &&
          "bigint" in options;
        vi.spyOn(fsp, "stat").mockImplementation((async (...args: Parameters<typeof fsp.stat>) => {
          const stats = await originalStat(...args);
          return reportsPathStatDev(args[0], args[1]) ? withDevice(stats, pathStatDev) : stats;
        }) as typeof fsp.stat);
        vi.spyOn(fsp, "lstat").mockImplementation((async (...args: Parameters<typeof fsp.lstat>) => {
          const stats = await originalLstat(...args);
          return reportsPathStatDev(args[0], args[1]) ? withDevice(stats, pathStatDev) : stats;
        }) as typeof fsp.lstat);

        const exempt = windowsPathStatDevIsUnreliable(process.platform, process.versions.uv);
        if (exempt) {
          const opened = await openConfinedReadableFile(realRoot, root, "source.ts");
          await opened.handle.close();
        } else {
          await expect(openConfinedReadableFile(realRoot, root, "source.ts")).rejects.toThrow(
            /\(possible path confinement race; dev changed: stat \{dev=\d+ /,
          );
        }
      });
    });
  });
});

/** `stats` as a path-based stat reports it, with `dev` replaced. */
function withDevice<Stat extends Stats | BigIntStats>(stats: Stat, dev: bigint): Stat {
  return new Proxy(stats, {
    get(target, property) {
      if (property === "dev") return dev;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
