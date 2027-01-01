import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as agentFacade from "../src/agent.js";
import { type AgentSession } from "../src/agent/session.js";
import { setAfterConfinedPathVerifiedForTests } from "../src/util/confined-file.js";
import { isSymlinkUnavailable } from "./helpers/filesystem.js";
import { SWIFT_EXTENSION_OWNER_FILES } from "./helpers/swift-extension-owner-fixture.js";

const { createAgentSession, formatAgentFileViewResponse, getCodegraphFileView, getCodegraphFileViewWithSession } =
  agentFacade;

const publicFileViewFacades = [
  {
    name: "agent",
    formatAgentFileViewResponse: agentFacade.formatAgentFileViewResponse,
    getCodegraphFileView: agentFacade.getCodegraphFileView,
    getCodegraphFileViewWithSession: agentFacade.getCodegraphFileViewWithSession,
  },
] as const;

const FILE_VIEW_INPUT_LIMIT_BYTES = 16 * 1024 * 1024;
const tempPaths = new Set<string>();

async function makeTempDir(prefix: string): Promise<string> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempPaths.add(tempDir);
  return tempDir;
}

async function writeFile(root: string, relativePath: string, contents: string | Buffer): Promise<void> {
  const filePath = path.join(root, relativePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, contents);
}
async function writeSparseFile(root: string, relativePath: string, size: number): Promise<string> {
  const filePath = path.join(root, relativePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, "");
  await fs.truncate(filePath, size);
  return filePath;
}

function isMkfifoUnavailable(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "EPERM" || error.code === "ENOTSUP")
  );
}

afterEach(async () => {
  setAfterConfinedPathVerifiedForTests(undefined);
  await Promise.all(Array.from(tempPaths, async (tempPath) => await fs.rm(tempPath, { recursive: true, force: true })));
  tempPaths.clear();
});

describe("agent file view", () => {
  it.each(publicFileViewFacades)(
    "executes file reads, session reads, and response formatting through the $name facade",
    async ({
      formatAgentFileViewResponse: formatResponse,
      getCodegraphFileView: readFileView,
      getCodegraphFileViewWithSession: readFileViewWithSession,
    }) => {
      const root = await makeTempDir("cg-file-view-public-facade-");
      await writeFile(root, "facade.txt", "alpha\nbeta\n");
      const session: AgentSession = {
        root,
        checkFreshness: async () => {
          throw new Error("plain public file reads must not check session freshness");
        },
        loadProject: async () => {
          throw new Error("plain public file reads must not load a project index");
        },
        invalidate: () => undefined,
      };

      const direct = await readFileView({ root, file: "facade.txt", offset: 2, limit: 1, maxBytes: 100 });
      const withSession = await readFileViewWithSession(session, {
        root,
        file: "facade.txt",
        offset: 1,
        limit: 3,
        maxBytes: 100,
      });

      expect(direct).toMatchObject({
        file: "facade.txt",
        offset: 2,
        totalLines: 3,
        content: "2\tbeta",
        text: "beta",
        page: { nextOffset: 3 },
      });
      expect(withSession).toMatchObject({
        file: "facade.txt",
        offset: 1,
        totalLines: 3,
        content: "1\talpha\n2\tbeta\n3\t",
        text: "alpha\nbeta\n",
      });
      expect(formatResponse(direct)).toBe(
        [
          "File: facade.txt",
          "Lines 2-2 of 3",
          "2\tbeta",
          "Next page: codegraph file facade.txt --offset 3 --limit 1",
        ].join("\n"),
      );
    },
  );

  it("numbers the requested line range while retaining the full-file line count and final empty line", async () => {
    const root = await makeTempDir("cg-file-view-lines-");
    await writeFile(root, "notes.txt", "alpha\nbeta\ngamma\n");

    const middle = await getCodegraphFileView({ root, file: "notes.txt", offset: 2, limit: 2, maxBytes: 100 });

    expect(middle).toMatchObject({
      file: "notes.txt",
      offset: 2,
      limit: 2,
      totalLines: 4,
      content: "2\tbeta\n3\tgamma",
      lineFormat: "number-tab-line",
      text: "beta\ngamma",
      truncated: false,
      page: { nextOffset: 4 },
    });

    const finalEmptyLine = await getCodegraphFileView({
      root,
      file: "notes.txt",
      offset: 4,
      limit: 2,
      maxBytes: 100,
    });

    expect(finalEmptyLine).toMatchObject({
      offset: 4,
      totalLines: 4,
      content: "4\t",
      text: "",
      truncated: false,
    });
    expect(finalEmptyLine.page).toBeUndefined();
  });

  it("returns an explicit empty page when the requested offset is beyond EOF", async () => {
    const root = await makeTempDir("cg-file-view-beyond-eof-");
    await writeFile(root, "notes.txt", "alpha\nbeta\ngamma\n");

    const beyondEnd = await getCodegraphFileView({
      root,
      file: "notes.txt",
      offset: 10,
      limit: 2,
      maxBytes: 100,
    });

    expect(beyondEnd.content).toBe("");
    expect(beyondEnd.text).toBe("");
    expect(beyondEnd.totalLines).toBe(4);
    expect(beyondEnd.page).toBeUndefined();
    expect(formatAgentFileViewResponse(beyondEnd)).toBe("File: notes.txt\nLines: none at offset 10 of 4");
  });

  it("continues at the next whole line after byte truncation and reads beyond the first byte window", async () => {
    const root = await makeTempDir("cg-file-view-pages-");
    await writeFile(root, "paged notes.txt", "alphabet\nsecond\nthird");

    const firstPage = await getCodegraphFileView({
      root,
      file: "paged notes.txt",
      offset: 1,
      limit: 2,
      maxBytes: 3,
    });

    expect(firstPage).toMatchObject({
      totalLines: 3,
      content: "1\talp",
      text: "alp",
      truncated: true,
      page: { nextOffset: 2 },
    });
    expect(formatAgentFileViewResponse(firstPage)).toBe(
      [
        "File: paged notes.txt",
        "Lines 1-1 of 3",
        "1\talp",
        "Content was truncated by the 500000-byte hard limit or a smaller requested maxBytes.",
        "Next page: codegraph file 'paged notes.txt' --offset 2 --limit 2",
      ].join("\n"),
    );

    const nextPage = await getCodegraphFileView({
      root,
      file: "paged notes.txt",
      offset: 2,
      limit: 2,
      maxBytes: 12,
    });

    expect(nextPage).toMatchObject({
      offset: 2,
      totalLines: 3,
      content: "2\tsecond\n3\tthird",
      text: "second\nthird",
      truncated: false,
    });
    expect(nextPage.page).toBeUndefined();
  });

  it("rejects lexical and symlink escapes after resolving real paths", async () => {
    const root = await makeTempDir("cg-file-view-root-");
    const outside = await makeTempDir("cg-file-view-outside-");
    const outsideFile = path.join(outside, "secret.txt");
    await fs.writeFile(outsideFile, "outside\n", "utf8");

    await expect(getCodegraphFileView({ root, file: outsideFile, limit: 1, maxBytes: 100 })).rejects.toThrow(
      /File is outside project root:/,
    );

    const linkedFile = path.join(root, "linked-secret.txt");
    try {
      await fs.symlink(outsideFile, linkedFile, "file");
    } catch (error) {
      if (isSymlinkUnavailable(error)) return;
      throw error;
    }

    await expect(getCodegraphFileView({ root, file: "linked-secret.txt", limit: 1, maxBytes: 100 })).rejects.toThrow(
      /File is outside project root:/,
    );
  });

  it("refuses a TOCTOU symlink swap between confinement and open", async () => {
    // Deterministic interleaving: setAfterConfinedPathVerifiedForTests runs after realpath
    // confinement succeeds (lstat already captured) and before the descriptor opens, swapping the
    // verified path for an outside symlink.
    const root = await makeTempDir("cg-file-view-toctou-root-");
    const outside = await makeTempDir("cg-file-view-toctou-outside-");
    const victimRelative = "victim.txt";
    const victimPath = path.join(root, victimRelative);
    const outsideFile = path.join(outside, "secret.txt");
    const outsideMarker = "TOCTOU_OUTSIDE_SECRET_CONTENT";
    await fs.writeFile(victimPath, "inside-safe-content\n", "utf8");
    await fs.writeFile(outsideFile, `${outsideMarker}\n`, "utf8");

    const probeLink = path.join(root, "symlink-probe");
    try {
      await fs.symlink(outsideFile, probeLink, "file");
      await fs.unlink(probeLink);
    } catch (error) {
      if (isSymlinkUnavailable(error)) return;
      throw error;
    }

    setAfterConfinedPathVerifiedForTests(async (realPath) => {
      if (path.resolve(realPath) !== path.resolve(victimPath)) return;
      await fs.unlink(victimPath);
      await fs.symlink(outsideFile, victimPath, "file");
    });

    await expect(getCodegraphFileView({ root, file: victimRelative, limit: 10, maxBytes: 100 })).rejects.toThrow(
      /Confined file target is not a file:|File changed between verification and open:/,
    );
  });

  it("refuses a TOCTOU FIFO swap between confinement and open without hanging", async () => {
    // Guards the O_NONBLOCK fix: opening a FIFO with O_RDONLY blocks until a writer connects,
    // so without O_NONBLOCK a verified regular file swapped for a FIFO would hang this open
    // forever instead of failing fast once fstat proves the descriptor is not a regular file.
    // FIFOs are a POSIX filesystem feature; Windows has no equivalent node reachable through
    // fs.open, so this race cannot be reproduced there.
    if (process.platform === "win32") return;
    const root = await makeTempDir("cg-file-view-fifo-race-root-");
    const victimRelative = "victim.txt";
    const victimPath = path.join(root, victimRelative);
    const fifoPath = path.join(root, "victim.fifo");
    await fs.writeFile(victimPath, "inside-safe-content\n", "utf8");

    try {
      execFileSync("mkfifo", [fifoPath], { windowsHide: true });
    } catch (error) {
      if (isMkfifoUnavailable(error)) return;
      throw error;
    }

    setAfterConfinedPathVerifiedForTests(async (realPath) => {
      if (path.resolve(realPath) !== path.resolve(victimPath)) return;
      await fs.unlink(victimPath);
      await fs.rename(fifoPath, victimPath);
    });

    await expect(getCodegraphFileView({ root, file: victimRelative, limit: 10, maxBytes: 100 })).rejects.toThrow(
      /Confined file target is not a file:/,
    );
  }, 5_000);

  it("refuses a TOCTOU hard-link replacement between confinement and open", async () => {
    const root = await makeTempDir("cg-file-view-hardlink-race-root-");
    const outside = await makeTempDir("cg-file-view-hardlink-race-outside-");
    const victimRelative = "victim.txt";
    const victimPath = path.join(root, victimRelative);
    const outsideFile = path.join(outside, "secret.txt");
    await fs.writeFile(victimPath, "inside-safe-content\n", "utf8");
    await fs.writeFile(outsideFile, "TOCTOU_OUTSIDE_SECRET_CONTENT\n", "utf8");

    setAfterConfinedPathVerifiedForTests(async (realPath) => {
      if (path.resolve(realPath) !== path.resolve(victimPath)) return;
      await fs.unlink(victimPath);
      await fs.link(outsideFile, victimPath);
    });

    await expect(getCodegraphFileView({ root, file: victimRelative, limit: 10, maxBytes: 100 })).rejects.toThrow(
      /File changed between verification and open:/,
    );
  });

  it("refuses a symlink-alias target swap while resolving confinement", async () => {
    const root = await makeTempDir("cg-file-view-alias-race-root-");
    const safeFile = path.join(root, "safe.txt");
    const replacementFile = path.join(root, "replacement.txt");
    const aliasFile = path.join(root, "alias.txt");
    await fs.writeFile(safeFile, "inside-safe-content\n", "utf8");
    await fs.writeFile(replacementFile, "TOCTOU_REPLACEMENT_CONTENT\n", "utf8");
    try {
      await fs.symlink(safeFile, aliasFile, "file");
    } catch (error) {
      if (isSymlinkUnavailable(error)) return;
      throw error;
    }

    const originalRealpath = fs.realpath.bind(fs);
    const realpath = vi.spyOn(fs, "realpath");
    let swapped = false;
    realpath.mockImplementation(async (candidate) => {
      const resolved = await originalRealpath(candidate);
      if (!swapped && path.resolve(String(candidate)) === path.resolve(aliasFile)) {
        swapped = true;
        await fs.unlink(aliasFile);
        await fs.symlink(replacementFile, aliasFile, "file");
      }
      return resolved;
    });

    try {
      await expect(getCodegraphFileView({ root, file: "alias.txt", limit: 10, maxBytes: 100 })).rejects.toThrow(
        /File changed during confinement:|File changed between verification and open:/,
      );
    } finally {
      realpath.mockRestore();
    }
  });

  it("rejects a mismatched fallback identity when lstat does not expose a device", async () => {
    const root = await makeTempDir("cg-file-view-lstat-device-fallback-");
    const victimPath = path.join(root, "victim.txt");
    await fs.writeFile(victimPath, "inside-safe-content\n", "utf8");

    const originalLstat = fs.lstat.bind(fs);
    const lstat = vi.spyOn(fs, "lstat").mockImplementation(async (candidate, options) => {
      const stat = await originalLstat(candidate, options as { bigint: true });
      if (path.resolve(String(candidate)) !== path.resolve(victimPath)) return stat;
      return Object.assign(Object.create(stat), {
        birthtimeNs: stat.birthtimeNs + 1n,
        dev: 0n,
      });
    });

    try {
      await expect(getCodegraphFileView({ root, file: "victim.txt", limit: 10, maxBytes: 100 })).rejects.toThrow(
        /File changed between verification and open:/,
      );
    } finally {
      lstat.mockRestore();
    }
  });

  it("accepts a matched fallback identity when lstat does not expose a device", async () => {
    const root = await makeTempDir("cg-file-view-lstat-device-fallback-match-");
    const victimPath = path.join(root, "victim.txt");
    await fs.writeFile(victimPath, "inside-safe-content\n", "utf8");

    const originalLstat = fs.lstat.bind(fs);
    const lstat = vi.spyOn(fs, "lstat").mockImplementation(async (candidate, options) => {
      const stat = await originalLstat(candidate, options as { bigint: true });
      if (path.resolve(String(candidate)) !== path.resolve(victimPath)) return stat;
      // Birth time is unchanged; only the device id is unavailable, as on some lstat paths.
      return Object.assign(Object.create(stat), { dev: 0n });
    });

    try {
      const view = await getCodegraphFileView({ root, file: "victim.txt", limit: 10, maxBytes: 100 });
      expect(view.content).toBe("1\tinside-safe-content\n2\t");
    } finally {
      lstat.mockRestore();
    }
  });

  it("refuses a TOCTOU parent-directory symlink swap between confinement and open", async () => {
    const root = await makeTempDir("cg-file-view-parent-symlink-race-root-");
    const outside = await makeTempDir("cg-file-view-parent-symlink-race-outside-");
    const victimRelative = path.join("inside", "victim.txt");
    const insideDirectory = path.join(root, "inside");
    const victimPath = path.join(root, victimRelative);
    const outsideVictim = path.join(outside, "victim.txt");
    await fs.mkdir(insideDirectory);
    await fs.writeFile(victimPath, "inside-safe-content\n", "utf8");
    await fs.writeFile(outsideVictim, "TOCTOU_OUTSIDE_SECRET_CONTENT\n", "utf8");

    const probeLink = path.join(root, "symlink-probe");
    try {
      await fs.symlink(outside, probeLink, "junction");
      await fs.unlink(probeLink);
    } catch (error) {
      if (isSymlinkUnavailable(error)) return;
      throw error;
    }

    setAfterConfinedPathVerifiedForTests(async (realPath) => {
      if (path.resolve(realPath) !== path.resolve(victimPath)) return;
      await fs.rm(insideDirectory, { recursive: true });
      await fs.symlink(outside, insideDirectory, "junction");
    });

    await expect(getCodegraphFileView({ root, file: victimRelative, limit: 10, maxBytes: 100 })).rejects.toThrow(
      /File changed between verification and open:/,
    );
  });

  it("still reads ordinary text through an in-root symlink", async () => {
    const root = await makeTempDir("cg-file-view-inroot-symlink-");
    const targetFile = path.join(root, "target-notes.txt");
    const linkedFile = path.join(root, "alias-notes.txt");
    await fs.writeFile(targetFile, "in-root-symlink-body\n", "utf8");
    try {
      await fs.symlink(targetFile, linkedFile, "file");
    } catch (error) {
      if (isSymlinkUnavailable(error)) return;
      throw error;
    }

    const result = await getCodegraphFileView({ root, file: "alias-notes.txt", limit: 10, maxBytes: 100 });
    expect(result).toMatchObject({
      file: "alias-notes.txt",
      text: "in-root-symlink-body\n",
      content: "1\tin-root-symlink-body\n2\t",
    });
  });

  it("redacts a sensitive in-root symlink target even when the requested filename is benign", async () => {
    const root = await makeTempDir("cg-file-view-sensitive-symlink-");
    const targetFile = path.join(root, ".env");
    const linkedFile = path.join(root, "project-notes.txt");
    const secretValue = "symlink-target-secret";
    await fs.writeFile(targetFile, `API_TOKEN=${secretValue}\n`, "utf8");

    try {
      await fs.symlink(targetFile, linkedFile, "file");
    } catch (error) {
      if (isSymlinkUnavailable(error)) return;
      throw error;
    }

    const redacted = await getCodegraphFileView({ root, file: "project-notes.txt", limit: 10, maxBytes: 100 });

    expect(redacted).toMatchObject({
      file: "project-notes.txt",
      totalLines: 2,
      text: "Sensitive environment values omitted.\nKeys: API_TOKEN",
      content: "1\tSensitive environment values omitted.\n2\tKeys: API_TOKEN",
      sensitive: { kind: "environment", redacted: true, allowSensitiveRequired: true },
    });
    expect(JSON.stringify(redacted)).not.toContain(secretValue);
  });

  it("keeps a key-material symlink alias metadata-only when its target is a sensitive text config", async () => {
    const root = await makeTempDir("cg-file-view-key-alias-");
    const targetFile = path.join(root, ".env");
    const linkedFile = path.join(root, "id_rsa");
    const secretValue = "key-alias-target-secret";
    const payload = `API_TOKEN=${secretValue}\n`;
    await fs.writeFile(targetFile, payload, "utf8");

    try {
      await fs.symlink(targetFile, linkedFile, "file");
    } catch (error) {
      if (isSymlinkUnavailable(error)) return;
      throw error;
    }

    const readFileSpy = vi.spyOn(fs, "readFile");
    const probe = await fs.open(targetFile, "r");
    const handleProto = Object.getPrototypeOf(probe);
    const handleReadSpy = vi.spyOn(handleProto, "read");
    const handleReadFileSpy = vi.spyOn(handleProto, "readFile");
    await probe.close();

    try {
      const redacted = await getCodegraphFileView({ root, file: "id_rsa", limit: 10, maxBytes: 100 });

      expect(redacted).toMatchObject({
        file: "id_rsa",
        totalLines: 2,
        text: `Sensitive key material omitted.\nSize: ${Buffer.byteLength(payload)} bytes.`,
        content: `1\tSensitive key material omitted.\n2\tSize: ${Buffer.byteLength(payload)} bytes.`,
        sensitive: { kind: "key-material", redacted: true, allowSensitiveRequired: true },
      });
      expect(JSON.stringify(redacted)).not.toContain(secretValue);
      // Descriptor open+fstat is required for TOCTOU-safe size metadata; content must stay unread.
      expect(readFileSpy).not.toHaveBeenCalled();
      expect(handleReadSpy).not.toHaveBeenCalled();
      expect(handleReadFileSpy).not.toHaveBeenCalled();
    } finally {
      readFileSpy.mockRestore();
      handleReadSpy.mockRestore();
      handleReadFileSpy.mockRestore();
    }
  });

  it("keeps graph context opt-in and reports only the target's direct importer", async () => {
    const root = await makeTempDir("cg-file-view-graph-");
    await writeFile(root, "src/auth.ts", "export function validateUser() { return true; }\n");
    await writeFile(
      root,
      "src/server.ts",
      "import { validateUser } from './auth';\nexport const allowed = validateUser();\n",
    );
    await writeFile(root, "src/api.ts", "import { allowed } from './server';\nexport const response = allowed;\n");

    const plain = await getCodegraphFileView({ root, file: "src/auth.ts", limit: 1, maxBytes: 100 });
    expect(plain.content).toBe("1\texport function validateUser() { return true; }");
    expect(plain.graphContext).toBeUndefined();

    const contextual = await getCodegraphFileView({
      root,
      file: "src/auth.ts",
      limit: 1,
      maxBytes: 100,
      includeGraphContext: true,
    });

    expect(contextual.graphContext?.usedBy).toEqual(["src/server.ts"]);
    expect(contextual.graphContext?.symbols).toContainEqual({ name: "validateUser", kind: "function", line: 1 });
  });

  it("lists a Swift extension's members but not its header in graph context symbols", async () => {
    const root = await makeTempDir("cg-file-view-swift-extension-");
    for (const [file, source] of Object.entries(SWIFT_EXTENSION_OWNER_FILES)) await writeFile(root, file, source);

    const extension = await getCodegraphFileView({
      root,
      file: "Extensions.swift",
      limit: 1,
      maxBytes: 100,
      includeGraphContext: true,
    });
    expect(extension.graphContext?.symbols).toEqual([{ name: "added", kind: "function", line: 1 }]);
    const models = await getCodegraphFileView({
      root,
      file: "Models.swift",
      limit: 1,
      maxBytes: 100,
      includeGraphContext: true,
    });
    expect(models.graphContext?.symbols).toEqual([{ name: "Widget", kind: "class", line: 1 }]);
  });

  it("does not perform freshness or project-index work for a plain session read", async () => {
    const root = await makeTempDir("cg-file-view-index-free-");
    await writeFile(root, "plain.txt", "live bytes\n");
    const forbiddenSessionWork = async (): Promise<never> => {
      throw new Error("plain file reads must not touch the project session");
    };
    const session: AgentSession = {
      root,
      checkFreshness: forbiddenSessionWork,
      loadProject: forbiddenSessionWork,
      invalidate: () => undefined,
    };

    const response = await getCodegraphFileViewWithSession(session, {
      root,
      file: "plain.txt",
      limit: 1,
      maxBytes: 100,
    });

    expect(response.content).toBe("1\tlive bytes");
    expect(response.graphContext).toBeUndefined();
  });

  it("returns current disk bytes even when the supplied session snapshot is stale", async () => {
    const root = await makeTempDir("cg-file-view-stale-");
    await writeFile(root, "state.ts", "export const state = 'old';\n");
    const session = createAgentSession({ root });
    await session.loadProject({ symbolGraph: "skip" });
    await writeFile(root, "state.ts", "export const state = 'live';\n");

    const response = await getCodegraphFileViewWithSession(session, {
      root,
      file: "state.ts",
      limit: 1,
      maxBytes: 100,
    });

    expect(response.content).toBe("1\texport const state = 'live';");
    expect(response.text).toBe("export const state = 'live';");
  });

  it("rejects NUL-bearing content even when its extension looks textual", async () => {
    const root = await makeTempDir("cg-file-view-binary-");
    await writeFile(root, "payload.txt", Buffer.from([0x61, 0x62, 0x00, 0x63]));

    await expect(getCodegraphFileView({ root, file: "payload.txt", limit: 10, maxBytes: 100 })).rejects.toThrow(
      /Binary files are not supported:/,
    );
  });

  it("rejects malformed UTF-8 on an unselected later line outside the returned byte window", async () => {
    const root = await makeTempDir("cg-file-view-invalid-later-utf8-");
    await writeFile(
      root,
      "later-line.txt",
      Buffer.concat([Buffer.from("selected\nvalid but unselected\n", "utf8"), Buffer.from([0xff]), Buffer.from("\n")]),
    );

    await expect(
      getCodegraphFileView({ root, file: "later-line.txt", offset: 1, limit: 1, maxBytes: 4 }),
    ).rejects.toThrow(/Binary or non-UTF-8 files are not supported:/);
  });

  it("rejects an invalid UTF-8 continuation crossing the 64 KiB read boundary outside the selected page", async () => {
    const root = await makeTempDir("cg-file-view-invalid-boundary-utf8-");
    const selectedLine = Buffer.from("selected\n", "utf8");
    const readBufferBytes = 64 * 1024;
    const padding = Buffer.alloc(readBufferBytes - selectedLine.length - 1, 0x61);
    await writeFile(root, "boundary.txt", Buffer.concat([selectedLine, padding, Buffer.from([0xc3, 0x28])]));

    await expect(
      getCodegraphFileView({ root, file: "boundary.txt", offset: 1, limit: 1, maxBytes: 8 }),
    ).rejects.toThrow(/Binary or non-UTF-8 files are not supported:/);
  });

  it.each([
    { name: "invalid continuation", file: "invalid-continuation.ts", bytes: [0xc3, 0x28] },
    { name: "incomplete final sequence", file: "incomplete-sequence.md", bytes: [0xe2, 0x82] },
  ])("rejects $name bytes in text-looking files", async ({ file, bytes }) => {
    const root = await makeTempDir("cg-file-view-invalid-utf8-");
    await writeFile(root, file, Buffer.concat([Buffer.from("valid prefix\n", "utf8"), Buffer.from(bytes)]));

    await expect(getCodegraphFileView({ root, file, limit: 10, maxBytes: 100 })).rejects.toThrow(
      /Binary or non-UTF-8 files are not supported:/,
    );
  });

  it.each([
    {
      name: "NUL in an environment file",
      file: ".env",
      invalidBytes: [0x00],
      expectedError: /Binary files are not supported:/,
    },
    {
      name: "malformed UTF-8 in a credential config",
      file: "credentials.json",
      invalidBytes: [0xff],
      expectedError: /Binary or non-UTF-8 files are not supported:/,
    },
    {
      name: "incomplete trailing UTF-8 in an environment file",
      file: ".env.production",
      invalidBytes: [0xe2, 0x82],
      expectedError: /Binary or non-UTF-8 files are not supported:/,
    },
  ])("rejects $name beyond the bounded sensitive-summary prefix", async ({ file, invalidBytes, expectedError }) => {
    const root = await makeTempDir("cg-file-view-sensitive-invalid-");
    const structuralScanBytes = 64 * 1024;
    const keyAndValue = Buffer.from("API_TOKEN=summary-prefix-secret\n", "utf8");
    const padding = Buffer.alloc(structuralScanBytes - keyAndValue.length, 0x61);
    await writeFile(root, file, Buffer.concat([keyAndValue, padding, Buffer.from(invalidBytes)]));

    await expect(getCodegraphFileView({ root, file, offset: 1, limit: 1, maxBytes: 16 })).rejects.toThrow(
      expectedError,
    );
  });

  it.each([
    { name: "ordinary text", file: "oversized.txt" },
    { name: "recognized sensitive config", file: "credentials.json" },
  ])("rejects a $name file above the bounded file-view input limit", async ({ file }) => {
    const root = await makeTempDir("cg-file-view-input-limit-");
    const filePath = await writeSparseFile(root, file, FILE_VIEW_INPUT_LIMIT_BYTES + 1);

    await expect(getCodegraphFileView({ root, file, limit: 1, maxBytes: 1 })).rejects.toThrow(
      `File exceeds the 16777216-byte file view input limit: ${filePath}`,
    );
  });

  it("enforces the input limit when a text file grows after its initial size check", async () => {
    const root = await makeTempDir("cg-file-view-growth-limit-");
    const filePath = path.join(root, "growth-race.txt");
    await writeFile(root, "growth-race.txt", "initial\n");
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, "open");
    let grewFile = false;

    openSpy.mockImplementation(async (target, flags) => {
      if (!grewFile && path.resolve(String(target)) === path.resolve(filePath)) {
        grewFile = true;
        const growthHandle = await originalOpen(filePath, "w");
        const chunk = Buffer.alloc(64 * 1024, 0x61);
        let remainingBytes = FILE_VIEW_INPUT_LIMIT_BYTES + 1;
        try {
          while (remainingBytes) {
            const bytesToWrite = Math.min(chunk.length, remainingBytes);
            const { bytesWritten } = await growthHandle.write(chunk, 0, bytesToWrite, null);
            remainingBytes -= bytesWritten;
          }
        } finally {
          await growthHandle.close();
        }
      }
      return await originalOpen(target, flags);
    });

    try {
      await expect(getCodegraphFileView({ root, file: "growth-race.txt", limit: 1, maxBytes: 1 })).rejects.toThrow(
        `File exceeds the 16777216-byte file view input limit: ${filePath}`,
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it.each([
    ["prod.tfvars", 'region = "eu"\nkey = <<EOT\ntail_of_key=\nEOT\n', ["eu", "tail_of_key", "region"]],
    ["env/prod.auto.tfvars.json", '{ "region": "eu", "token": "json-secret" }\n', ["eu", "json-secret", "region"]],
    ["terraform.tfstate", '{ "outputs": { "password": { "value": "state-secret" } } }\n', ["state-secret", "outputs"]],
    ["terraform.tfstate.1700000000.backup", '{ "password": "old-secret" }\n', ["old-secret"]],
  ])("shows only the size of %s unless values are allowed", async (file, raw, hidden) => {
    const root = await makeTempDir("cg-file-view-terraform-values-");
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(root, file, raw);
    const view = await getCodegraphFileView({ root, file });
    expect(view.text).toBe(`Sensitive Terraform values omitted.\nSize: ${raw.length} bytes.`);
    expect(view.sensitive).toEqual({ kind: "terraform-values", redacted: true, allowSensitiveRequired: true });
    for (const text of hidden) expect(JSON.stringify(view)).not.toContain(text);
    expect((await getCodegraphFileView({ root, file, allowSensitive: true })).text).toBe(raw);
  });

  it("reads the source of a module beside its values", async () => {
    const root = await makeTempDir("cg-file-view-terraform-source-");
    await writeFile(root, "tfvars.tf", 'variable "region" {}\n');
    expect(await getCodegraphFileView({ root, file: "tfvars.tf" })).not.toHaveProperty("sensitive");
  });

  it("does not take the last line of a key over several lines for the name of a value", async () => {
    const root = await makeTempDir("cg-file-view-multiline-key-");
    await writeFile(
      root,
      ".env",
      'NAME=app\nKEY="-----BEGIN KEY-----\nMIIEsecretBody\nsecretTail==\n-----END KEY-----"\nURL: x\n',
    );
    const view = await getCodegraphFileView({ root, file: ".env" });
    expect(view.text).toContain("Keys: KEY, NAME, URL");
    expect(view.text).not.toContain("secretTail");
  });

  const sensitiveConfigFixtures = [
    {
      file: ".npmrc",
      kind: "authentication-config",
      raw: "_authToken=npm-token-value\n",
      expectedKeys: "_authToken",
      secretValues: ["npm-token-value"],
    },
    {
      file: ".pypirc",
      kind: "authentication-config",
      raw: "[pypi]\nusername=release-user\npassword=pypi-password-value\n",
      expectedKeys: "password, username",
      secretValues: ["release-user", "pypi-password-value"],
    },
    {
      file: ".netrc",
      kind: "authentication-config",
      raw: "machine registry.example.test login ci-user password netrc-password-value\n",
      expectedKeys: "login, machine, password",
      secretValues: ["registry.example.test", "ci-user", "netrc-password-value"],
    },
    {
      file: "credentials.json",
      kind: "credential-config",
      raw: '{\n  "client_id": "build-client",\n  "client_secret": "json-secret-value"\n}\n',
      expectedKeys: "client_id, client_secret",
      secretValues: ["build-client", "json-secret-value"],
    },
    {
      file: "secrets.production.yaml",
      kind: "credential-config",
      raw: "account: deploy-user\npassword: yaml-secret-value\n",
      expectedKeys: "account, password",
      secretValues: ["deploy-user", "yaml-secret-value"],
    },
    {
      file: "service-account.toml",
      kind: "credential-config",
      raw: 'project_id = "service-project"\nprivate_key = "toml-secret-value"\n',
      expectedKeys: "private_key, project_id",
      secretValues: ["service-project", "toml-secret-value"],
    },
    {
      file: "credential.ini",
      kind: "credential-config",
      raw: "[default]\naccess_key=ini-access-value\nsecret_key=ini-secret-value\n",
      expectedKeys: "access_key, secret_key",
      secretValues: ["ini-access-value", "ini-secret-value"],
    },
  ] as const;

  it.each(sensitiveConfigFixtures)(
    "redacts $kind values in $file by default and returns exact raw text only when allowed",
    async ({ file, kind, raw, expectedKeys, secretValues }) => {
      const root = await makeTempDir("cg-file-view-sensitive-config-");
      await writeFile(root, file, raw);

      const redacted = await getCodegraphFileView({ root, file, limit: 20, maxBytes: 1024 });
      const expectedSummary = `Sensitive ${kind} values omitted.\nKeys: ${expectedKeys}`;

      expect(redacted).toMatchObject({
        file,
        totalLines: 2,
        text: expectedSummary,
        content: `1\tSensitive ${kind} values omitted.\n2\tKeys: ${expectedKeys}`,
        sensitive: { kind, redacted: true, allowSensitiveRequired: true },
      });
      for (const secretValue of secretValues) {
        expect(JSON.stringify(redacted)).not.toContain(secretValue);
      }

      const allowed = await getCodegraphFileView({
        root,
        file,
        limit: 20,
        maxBytes: 1024,
        allowSensitive: true,
      });

      expect(allowed.text).toBe(raw);
      expect(allowed).toMatchObject({
        file,
        sensitive: { kind, redacted: false, allowSensitiveRequired: true },
      });
    },
  );

  const keyBundleFixtures = [
    { file: "client-identity.p12", marker: "p12-private-key-secret" },
    { file: "client-identity.pfx", marker: "pfx-private-key-secret" },
  ] as const;

  it.each(keyBundleFixtures)(
    "redacts valid UTF-8 $file metadata and rejects raw access by binary extension",
    async ({ file, marker }) => {
      const root = await makeTempDir("cg-file-view-key-bundle-");
      const payload = `${marker}\notherwise ordinary text\n`;
      await writeFile(root, file, payload);

      const redacted = await getCodegraphFileView({ root, file, limit: 10, maxBytes: 100 });

      expect(redacted).toMatchObject({
        file,
        totalLines: 2,
        text: `Sensitive key material omitted.\nSize: ${Buffer.byteLength(payload)} bytes.`,
        content: `1\tSensitive key material omitted.\n2\tSize: ${Buffer.byteLength(payload)} bytes.`,
        sensitive: { kind: "key-material", redacted: true, allowSensitiveRequired: true },
      });
      expect(JSON.stringify(redacted)).not.toContain(marker);

      await expect(
        getCodegraphFileView({ root, file, limit: 10, maxBytes: 100, allowSensitive: true }),
      ).rejects.toThrow(/Binary files are not supported:/);
    },
  );

  const customSshPrivateKeyFixtures = [
    { file: "id_ci", marker: "ci-private-key-marker" },
    { file: "id_github", marker: "github-private-key-marker" },
  ] as const;

  it.each(customSshPrivateKeyFixtures)(
    "keeps custom SSH private key $file metadata-only until sensitive access is allowed",
    async ({ file, marker }) => {
      const root = await makeTempDir("cg-file-view-custom-ssh-key-");
      const raw = `-----BEGIN OPENSSH PRIVATE KEY-----\n${marker}\n-----END OPENSSH PRIVATE KEY-----\n`;
      await writeFile(root, file, raw);
      const openSpy = vi.spyOn(fs, "open");
      const readFileSpy = vi.spyOn(fs, "readFile");

      try {
        const redacted = await getCodegraphFileView({ root, file, limit: 10, maxBytes: 1024 });

        expect(redacted).toMatchObject({
          file,
          totalLines: 2,
          text: `Sensitive key material omitted.\nSize: ${Buffer.byteLength(raw)} bytes.`,
          content: `1\tSensitive key material omitted.\n2\tSize: ${Buffer.byteLength(raw)} bytes.`,
          sensitive: { kind: "key-material", redacted: true, allowSensitiveRequired: true },
        });
        expect(JSON.stringify(redacted)).not.toContain(marker);
        expect(readFileSpy).not.toHaveBeenCalled();
        expect(openSpy).toHaveBeenCalled();
        openSpy.mockClear();

        const allowed = await getCodegraphFileView({
          root,
          file,
          limit: 10,
          maxBytes: 1024,
          allowSensitive: true,
        });

        expect(allowed).toMatchObject({
          file,
          totalLines: 4,
          text: raw,
          content: `1\t-----BEGIN OPENSSH PRIVATE KEY-----\n2\t${marker}\n3\t-----END OPENSSH PRIVATE KEY-----\n4\t`,
          sensitive: { kind: "key-material", redacted: false, allowSensitiveRequired: true },
        });
        expect(openSpy).toHaveBeenCalledTimes(1);
        expect(openSpy.mock.calls[0]?.[0]).toBe(path.join(root, file));
        expect(readFileSpy).not.toHaveBeenCalled();
      } finally {
        openSpy.mockRestore();
        readFileSpy.mockRestore();
      }
    },
  );

  it("returns an id_-prefixed OpenSSH public key as ordinary raw text without sensitive access", async () => {
    const root = await makeTempDir("cg-file-view-custom-ssh-public-key-");
    const file = "id_ci.pub";
    const raw = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICI-public-key ci@example.test\n";
    await writeFile(root, file, raw);

    const result = await getCodegraphFileView({ root, file, limit: 10, maxBytes: 1024 });

    expect(result).toMatchObject({
      file,
      totalLines: 2,
      text: raw,
      content: `1\t${raw.trimEnd()}\n2\t`,
    });
    expect(result.sensitive).toBeUndefined();
  });

  it("returns key-material metadata without opening target bytes and opens the ordinary raw path only when allowed", async () => {
    const root = await makeTempDir("cg-file-view-key-metadata-only-");
    const keyFiles = [
      { file: "signing.key", marker: "key-private-marker" },
      { file: "certificate.pem", marker: "pem-private-marker" },
      { file: "id_ed25519", marker: "ssh-private-marker" },
      ...keyBundleFixtures,
    ];
    for (const { file, marker } of keyFiles) {
      await writeFile(root, file, `${marker}\n`);
    }
    const openSpy = vi.spyOn(fs, "open");
    const readFileSpy = vi.spyOn(fs, "readFile");

    try {
      for (const { file, marker } of keyFiles) {
        const redacted = await getCodegraphFileView({ root, file, limit: 10, maxBytes: 100 });
        expect(redacted).toMatchObject({
          file,
          text: `Sensitive key material omitted.\nSize: ${Buffer.byteLength(`${marker}\n`)} bytes.`,
          sensitive: { kind: "key-material", redacted: true, allowSensitiveRequired: true },
        });
        expect(JSON.stringify(redacted)).not.toContain(marker);
      }
      // Metadata uses descriptor open+fstat; content bytes must remain unread.
      expect(readFileSpy).not.toHaveBeenCalled();
      expect(openSpy).toHaveBeenCalled();
      openSpy.mockClear();

      const allowed = await getCodegraphFileView({
        root,
        file: keyFiles[0]!.file,
        limit: 10,
        maxBytes: 100,
        allowSensitive: true,
      });

      expect(allowed).toMatchObject({
        file: "signing.key",
        text: "key-private-marker\n",
        content: "1\tkey-private-marker\n2\t",
        sensitive: { kind: "key-material", redacted: false, allowSensitiveRequired: true },
      });
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(openSpy.mock.calls[0]?.[0]).toBe(path.join(root, "signing.key"));
      expect(readFileSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
      readFileSpy.mockRestore();
    }
  });

  it("keeps oversized key material metadata-only but caps explicit raw access", async () => {
    const root = await makeTempDir("cg-file-view-large-key-");
    const file = "oversized-signing.key";
    const oversizedBytes = FILE_VIEW_INPUT_LIMIT_BYTES + 1;
    const filePath = await writeSparseFile(root, file, oversizedBytes);
    const openSpy = vi.spyOn(fs, "open");
    const readFileSpy = vi.spyOn(fs, "readFile");

    try {
      const redacted = await getCodegraphFileView({ root, file, limit: 10, maxBytes: 100 });

      expect(redacted).toMatchObject({
        file,
        totalLines: 2,
        text: `Sensitive key material omitted.\nSize: ${oversizedBytes} bytes.`,
        content: `1\tSensitive key material omitted.\n2\tSize: ${oversizedBytes} bytes.`,
        sensitive: { kind: "key-material", redacted: true, allowSensitiveRequired: true },
      });
      // Descriptor open+fstat is required for TOCTOU-safe size metadata; content stays unread.
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(readFileSpy).not.toHaveBeenCalled();
      openSpy.mockClear();

      await expect(
        getCodegraphFileView({ root, file, limit: 10, maxBytes: 100, allowSensitive: true }),
      ).rejects.toThrow(`File exceeds the 16777216-byte file view input limit: ${filePath}`);
      // Open binds the descriptor for the size check; no content read follows.
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(readFileSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
      readFileSpy.mockRestore();
    }
  });

  it("rejects a directory whose name has a key-material suffix", async () => {
    const root = await makeTempDir("cg-file-view-key-directory-");
    await fs.mkdir(path.join(root, "identity.pem"));

    const directoryPath = path.join(root, "identity.pem");
    await expect(getCodegraphFileView({ root, file: directoryPath, limit: 10, maxBytes: 100 })).rejects.toThrow(
      `Confined file target is not a file: ${directoryPath.replace(/\\/g, "/")}`,
    );
  });

  it("returns metadata for a NUL-bearing .key file but validates and rejects explicit raw access", async () => {
    const root = await makeTempDir("cg-file-view-key-file-");
    const file = "signing.key";
    const marker = "private-key-secret";
    const payload = Buffer.concat([Buffer.from(marker, "utf8"), Buffer.from([0x00, 0xff])]);
    await writeFile(root, file, payload);

    const redacted = await getCodegraphFileView({ root, file, limit: 10, maxBytes: 100 });

    expect(redacted).toMatchObject({
      file,
      totalLines: 2,
      text: `Sensitive key material omitted.\nSize: ${payload.length} bytes.`,
      content: `1\tSensitive key material omitted.\n2\tSize: ${payload.length} bytes.`,
      sensitive: { kind: "key-material", redacted: true, allowSensitiveRequired: true },
    });
    expect(JSON.stringify(redacted)).not.toContain(marker);

    await expect(getCodegraphFileView({ root, file, limit: 10, maxBytes: 100, allowSensitive: true })).rejects.toThrow(
      /Binary files are not supported:/,
    );
  });

  it("redacts sensitive values into a key-only summary unless raw access is explicit", async () => {
    const root = await makeTempDir("cg-file-view-sensitive-");
    await writeFile(root, ".env", "API_TOKEN=super-secret\nUSER=alice\n");

    const redacted = await getCodegraphFileView({ root, file: ".env", limit: 10, maxBytes: 100 });

    expect(redacted).toMatchObject({
      file: ".env",
      totalLines: 2,
      text: "Sensitive environment values omitted.\nKeys: API_TOKEN, USER",
      content: "1\tSensitive environment values omitted.\n2\tKeys: API_TOKEN, USER",
      sensitive: { kind: "environment", redacted: true, allowSensitiveRequired: true },
    });

    const allowed = await getCodegraphFileView({
      root,
      file: ".env",
      limit: 10,
      maxBytes: 100,
      allowSensitive: true,
    });

    expect(allowed).toMatchObject({
      totalLines: 3,
      text: "API_TOKEN=super-secret\nUSER=alice\n",
      content: "1\tAPI_TOKEN=super-secret\n2\tUSER=alice\n3\t",
      sensitive: { kind: "environment", redacted: false, allowSensitiveRequired: true },
    });
  });
});
