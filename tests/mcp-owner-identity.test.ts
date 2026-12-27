import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { compiledRuntimeIdentity } from "../src/mcp/owner-identity.js";
import { normalizePath } from "../src/util/paths.js";
import { createTempRootRegistry, isSymlinkUnavailable } from "./helpers/filesystem.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const temp = createTempRootRegistry();

afterEach(async () => {
  await temp.cleanup();
});

/** The algorithm the owner used before its files were hashed concurrently: one awaited stream at a time. */
async function sequentialRuntimeIdentity(packageRoot: string): Promise<string> {
  const dist = path.join(packageRoot, "dist");
  const hash = createHash("sha256");
  const directories = [dist];
  for (let index = 0; index < directories.length; index += 1) {
    const directory = directories[index]!;
    const entries = await fs.readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => (left.name < right.name ? -1 : Number(left.name > right.name)));
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error("symbolic link");
      if (entry.isDirectory()) {
        directories.push(file);
      } else if (/\.(?:[cm]?js|json)$/u.test(entry.name)) {
        const fileHash = createHash("sha256");
        for await (const chunk of createReadStream(file)) fileHash.update(chunk);
        hash
          .update(normalizePath(path.relative(dist, file)))
          .update("\0")
          .update(fileHash.digest("hex"))
          .update("\0");
      }
    }
  }
  return hash.digest("hex");
}

async function writeTree(root: string, files: Record<string, string | Buffer>, order?: readonly string[]) {
  for (const relative of order ?? Object.keys(files)) {
    const target = path.join(root, "dist", relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, files[relative]!);
  }
}

// Sizes straddle the read chunk size so concurrent hashes finish out of listing order.
function fixtureFiles(): Record<string, string | Buffer> {
  const files: Record<string, string | Buffer> = {
    "cli.js": "export const cli = 1;\n",
    "mcp/shared-owner.js": "export const owner = 1;\n",
    "mcp/deep/inner.mjs": "export const inner = 1;\n",
    "bin/cli.cjs": "module.exports = 1;\n",
    "package.json": '{"type":"module"}\n',
    "big.js": Buffer.alloc(3 * 1024 * 1024 + 17, "a"),
    "cli.js.map": "not part of the runtime identity\n",
    "types.d.ts": "export type T = 1;\n",
  };
  for (let index = 0; index < 40; index += 1) {
    files[`generated/m${String(index).padStart(2, "0")}.js`] = `export const n = ${index};\n`.repeat(index + 1);
  }
  return files;
}

describe("compiledRuntimeIdentity", () => {
  it("matches the sequential algorithm for the built dist", async () => {
    await expect(compiledRuntimeIdentity(repositoryRoot)).resolves.toBe(
      await sequentialRuntimeIdentity(repositoryRoot),
    );
  });

  it("matches the sequential algorithm for a mixed-size tree and ignores creation order", async () => {
    const files = fixtureFiles();
    const forward = await temp.create("cg-identity-forward-");
    const backward = await temp.create("cg-identity-backward-");
    await writeTree(forward, files);
    await writeTree(backward, files, Object.keys(files).reverse());
    const expected = await sequentialRuntimeIdentity(forward);
    expect(await compiledRuntimeIdentity(forward)).toBe(expected);
    expect(await compiledRuntimeIdentity(backward)).toBe(expected);
  });

  it("detects a single byte change on either side of a read boundary", async () => {
    const root = await temp.create("cg-identity-boundary-");
    const boundary = 128 * 1024;
    const bytes = Buffer.alloc(2 * boundary + 1);
    await writeTree(root, { "bundle.js": bytes });
    const baseline = await compiledRuntimeIdentity(root);
    for (const offset of [boundary - 1, boundary]) {
      bytes[offset] = 1;
      await fs.writeFile(path.join(root, "dist", "bundle.js"), bytes);
      const changed = await compiledRuntimeIdentity(root);
      expect(changed).not.toBe(baseline);
      expect(changed).toBe(await sequentialRuntimeIdentity(root));
      bytes[offset] = 0;
    }
  });

  it("changes when a runtime file changes, is renamed, or is added, and not for other files", async () => {
    const files = fixtureFiles();
    const root = await temp.create("cg-identity-change-");
    await writeTree(root, files);
    const baseline = await compiledRuntimeIdentity(root);

    await fs.writeFile(path.join(root, "dist", "cli.js.map"), "changed source map\n");
    await fs.writeFile(path.join(root, "dist", "types.d.ts"), "export type T = 2;\n");
    expect(await compiledRuntimeIdentity(root)).toBe(baseline);

    // The last byte of the multi-chunk file must still count.
    const big = Buffer.from(files["big.js"] as Buffer);
    big[big.length - 1] = "b".charCodeAt(0);
    await fs.writeFile(path.join(root, "dist", "big.js"), big);
    const afterBigChange = await compiledRuntimeIdentity(root);
    expect(afterBigChange).not.toBe(baseline);
    expect(afterBigChange).toBe(await sequentialRuntimeIdentity(root));

    await fs.rename(
      path.join(root, "dist", "mcp", "deep", "inner.mjs"),
      path.join(root, "dist", "mcp", "deep", "renamed.mjs"),
    );
    const afterRename = await compiledRuntimeIdentity(root);
    expect(afterRename).not.toBe(afterBigChange);

    await fs.writeFile(path.join(root, "dist", "extra.js"), "export const extra = 1;\n");
    const afterAdd = await compiledRuntimeIdentity(root);
    expect(afterAdd).not.toBe(afterRename);
    expect(afterAdd).toBe(await sequentialRuntimeIdentity(root));
  });

  it("rejects a symbolic link in the runtime tree", async (context) => {
    const root = await temp.create("cg-identity-symlink-");
    await writeTree(root, { "cli.js": "export const cli = 1;\n" });
    try {
      await fs.symlink(path.join(root, "dist", "cli.js"), path.join(root, "dist", "linked.js"));
    } catch (error) {
      if (!isSymlinkUnavailable(error)) throw error;
      context.skip();
      return;
    }
    await expect(compiledRuntimeIdentity(root)).rejects.toThrow("must not be symbolic links");
  });
});
