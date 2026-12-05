import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chunkPath, type Chunk } from "../src/index.js";
import { captureCli } from "./helpers/cli.js";
import { createLinkedTempRoot, createTempRootRegistry, tryCreateDirectorySymlink } from "./helpers/filesystem.js";

const GREETER = [
  "/** Greets people. */",
  "export class Greeter {",
  '  prefix = "hi";',
  "  greet(name: string) {",
  "    return `${this.prefix} ${name}`;",
  "  }",
  "  bye() {",
  '    return "bye";',
  "  }",
  "}",
  "",
].join("\n");
const MIXED = ["export const alpha = 1, beta = 2;", "", "// Greets people politely.", "", GREETER].join("\n");
const KLASS = ["class K {", "  one() {", "    return 1;", "  }", "", "  two() {", "    return 2;", "  }", "}", ""].join(
  "\n",
);
const BOUNDS = ["--min-tokens", "1", "--max-tokens", "24"];

const roots = createTempRootRegistry();

afterEach(async () => {
  await roots.cleanup();
});

async function projectWith(files: Record<string, string>): Promise<string> {
  const root = await roots.create("codegraph-cli-chunk-");
  for (const [file, text] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fsp.writeFile(path.join(root, file), text, "utf8");
  }
  return root;
}

function parseChunks(stdout: string): Chunk[] {
  return JSON.parse(stdout) as Chunk[];
}

describe("codegraph chunk", () => {
  it("prints the same JSON from two checkouts, equal to chunkPath", async () => {
    const first = await projectWith({ "src/greeter.ts": GREETER });
    const second = await projectWith({ "src/greeter.ts": GREETER });
    const elsewhere = await roots.create("codegraph-cli-chunk-cwd-");

    const fromFirst = await captureCli(["chunk", "src/greeter.ts", "--json", ...BOUNDS], { cwd: first });
    const fromSecond = await captureCli(["chunk", "src/greeter.ts", "--json", ...BOUNDS], { cwd: second });
    const withRoot = await captureCli(
      ["chunk", path.join(second, "src", "greeter.ts"), "--root", second, "--json", ...BOUNDS],
      { cwd: elsewhere },
    );

    expect(fromFirst).toMatchObject({ stderr: "", exitCode: undefined });
    expect(fromSecond.stdout).toBe(fromFirst.stdout);
    expect(withRoot.stdout).toBe(fromFirst.stdout);
    const chunks = parseChunks(fromFirst.stdout);
    expect(chunks).toEqual(await chunkPath({ root: first, file: "src/greeter.ts", minTokens: 1, maxTokens: 24 }));
    expect(chunks.map((chunk) => [chunk.filePath, chunk.id.split(":").slice(0, 2).join(":")])).toEqual([
      ["src/greeter.ts", "typescript:src/greeter.ts"],
      ["src/greeter.ts", "typescript:src/greeter.ts"],
      ["src/greeter.ts", "typescript:src/greeter.ts"],
    ]);
  });

  it("reports the logical path through a root alias", async (context) => {
    const linked = await createLinkedTempRoot({
      realRootPrefix: "codegraph-cli-chunk-real-",
      parentPrefix: "codegraph-cli-chunk-alias-",
      linkName: "project",
    });
    if (!linked) {
      context.skip();
      return;
    }
    try {
      await fsp.mkdir(path.join(linked.realRoot, "src"));
      await fsp.writeFile(path.join(linked.realRoot, "src", "greeter.ts"), GREETER, "utf8");

      const real = await captureCli(["chunk", "src/greeter.ts", "--json"], { cwd: linked.realRoot });
      const alias = await captureCli(["chunk", "src/greeter.ts", "--json"], { cwd: linked.linkedRoot });
      // The real location as the file system resolves it: the temporary directory can itself sit behind a link.
      const physicalPath = path.join(await fsp.realpath(linked.realRoot), "src", "greeter.ts");
      const physicalFile = await captureCli(["chunk", physicalPath, "--root", linked.linkedRoot, "--json"], {
        cwd: linked.parent,
      });

      expect(real).toMatchObject({ stderr: "", exitCode: undefined });
      expect(alias.stdout).toBe(real.stdout);
      expect(physicalFile.stdout).toBe(real.stdout);
      expect(new Set(parseChunks(alias.stdout).map((chunk) => chunk.filePath))).toEqual(new Set(["src/greeter.ts"]));
    } finally {
      await fsp.rm(linked.parent, { recursive: true, force: true });
      await fsp.rm(linked.realRoot, { recursive: true, force: true });
    }
  });

  it("exits 2 for a file outside --root, through a link too", async (context) => {
    const root = await projectWith({ "src/inside.ts": "export const inside = 1;\n", "docs/notes.md": "# Notes\n" });
    const outside = await projectWith({ "outside.ts": "export const outside = 1;\n" });
    const outsideFile = path.join(outside, "outside.ts");
    const expectOutside = async (args: string[]) => {
      const result = await captureCli(["chunk", ...args, "--json"], { cwd: root });
      expect(result.exitCode, args.join(" ")).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("is outside project root");
      expect(result.stderr).toContain("Use --root to choose a project root that contains the file.");
    };

    await expectOutside([outsideFile]);
    await expectOutside([path.relative(root, outsideFile)]);
    // A file of the project that lies outside a narrower --root.
    await expectOutside([path.join(root, "src", "inside.ts"), "--root", path.join(root, "docs")]);
    const inside = await captureCli(["chunk", "src/inside.ts", "--json"], { cwd: root });
    expect(inside).toMatchObject({ stderr: "", exitCode: undefined });

    if (!(await tryCreateDirectorySymlink(outside, path.join(root, "linked")))) {
      context.skip();
      return;
    }
    await expectOutside([path.join("linked", "outside.ts")]);
  });

  it("prints one line per chunk, indented by depth, with its kind and names", async () => {
    const root = await projectWith({ "src/mixed.ts": MIXED, "src/klass.ts": KLASS });

    const partition = await captureCli(["chunk", "src/mixed.ts", ...BOUNDS], { cwd: root });
    const nested = await captureCli(["chunk", "src/klass.ts", "--min-tokens", "1", "--layout", "nested"], {
      cwd: root,
    });

    expect(partition).toMatchObject({ stderr: "", exitCode: undefined });
    expect(partition.stdout).toBe(
      [
        "5 chunk(s).",
        "- src/mixed.ts:1-2 variable alpha, beta (10 tokens)",
        "- src/mixed.ts:3-4 comment (6 tokens)",
        "- src/mixed.ts:5-7 class Greeter (18 tokens)",
        "  - src/mixed.ts:8-10 method greet (22 tokens)",
        "  - src/mixed.ts:11-14 method bye (11 tokens)",
        "",
      ].join("\n"),
    );
    expect(nested.stdout).toBe(
      [
        "3 chunk(s).",
        "- src/klass.ts:1-9 class K (20 tokens)",
        "  - src/klass.ts:2-5 method one (8 tokens)",
        "  - src/klass.ts:6-9 method two (9 tokens)",
        "",
      ].join("\n"),
    );
  });

  it("returns the overlapping chunks of --layout nested", async () => {
    const root = await projectWith({ "src/klass.ts": KLASS });

    const partition = await captureCli(["chunk", "src/klass.ts", "--json", "--min-tokens", "1"], { cwd: root });
    const nested = await captureCli(["chunk", "src/klass.ts", "--json", "--min-tokens", "1", "--layout", "nested"], {
      cwd: root,
    });

    expect(nested).toMatchObject({ stderr: "", exitCode: undefined });
    expect(parseChunks(nested.stdout)).toEqual(
      await chunkPath({ root, file: "src/klass.ts", minTokens: 1, layout: "nested" }),
    );
    expect(parseChunks(nested.stdout).map((chunk) => [chunk.names, chunk.depth])).toEqual([
      [["K"], 0],
      [["one"], 1],
      [["two"], 1],
    ]);
    expect(parseChunks(partition.stdout).map((chunk) => [chunk.names, chunk.depth])).toEqual([[["K"], 0]]);
  });

  it("rejects an unknown --layout value as a usage error", async () => {
    const root = await projectWith({ "src/klass.ts": KLASS });

    const result = await captureCli(["chunk", "src/klass.ts", "--layout", "flat"], { cwd: root });

    expect(result).toEqual({
      stdout: "",
      stderr: 'Invalid --layout value "flat". Expected partition or nested.\n',
      exitCode: 2,
    });
  });
});
