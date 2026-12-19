import { mkdtemp, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import { buildProjectIndex, buildProjectIndexIncremental } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { runGit } from "./helpers/git.js";
import {
  bindings,
  coldSnapshot,
  edges,
  probeAnswers,
  snapshotOf,
  writeFiles,
  type ProbeSites,
} from "./helpers/warm-builds.js";

/** A resolver samples the first and last `SAMPLE` bytes of a manifest; an edit between them is outside both. */
const SAMPLE = 4 * 1024;
const RESTORED_TIME = new Date("2024-01-01T00:00:00Z");

/** Lines of `# ` comments that pad a manifest past two samples without changing what it declares. */
function padding(label: string): string {
  return Array.from({ length: 250 }, (_, line) => `# ${label} padding line ${line}\n`).join("");
}

/**
 * Replaces `from` with `to`, which has the same length, and restores the modification time. The file keeps its size
 * and its mtime, so a signature of `mtime:size` cannot tell the edit from the original.
 */
async function sameStatEdit(file: string, from: string, to: string, outsideSamples: boolean): Promise<void> {
  expect(to).toHaveLength(from.length);
  const before = await stat(file);
  const text = await readFile(file, "utf8");
  const at = text.indexOf(from);
  expect(at, `${from} is in ${file}`).toBeGreaterThanOrEqual(0);
  if (outsideSamples) {
    expect(at).toBeGreaterThanOrEqual(SAMPLE);
    expect(at + from.length).toBeLessThanOrEqual(Buffer.byteLength(text) - SAMPLE);
  }
  await writeFile(file, text.replace(from, to), "utf8");
  await utimes(file, before.atime, before.mtime);
  const after = await stat(file);
  expect(after.size).toBe(before.size);
  expect(after.mtimeMs).toBe(before.mtimeMs);
}

type Variant = { cache: "memory" | "disk"; repository: boolean; cacheStrict: boolean };

const VARIANTS: readonly Variant[] = (["memory", "disk"] as const).flatMap((cache) =>
  [false, true].flatMap((repository) => [true, false].map((cacheStrict) => ({ cache, repository, cacheStrict }))),
);

const variantName = ({ cache, repository, cacheStrict }: Variant): string =>
  `${cache} cache, Git=${repository}, cacheStrict=${cacheStrict}`;

/** A tree in a temporary directory, with a cache directory outside it, committed when `repository` is set. */
async function withProject(
  variant: Variant,
  files: Record<string, string>,
  times: readonly string[],
  run: (root: string, options: Parameters<typeof buildProjectIndexIncremental>[1], reopen: () => void) => Promise<void>,
): Promise<void> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cg-manifest-same-stat-")));
  const cacheDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cg-manifest-same-stat-cache-")));
  const options = {
    cache: variant.cache,
    cacheStrict: variant.cacheStrict,
    ...(variant.cache === "disk" ? { cacheDir } : {}),
    logLevel: "silent",
    threads: 1,
  } as const;
  const reopen = (): void => {
    if (variant.cache !== "disk") return;
    closeDiskCacheDatabase(root, options);
    clearMemoryCache();
  };
  try {
    await writeFiles(root, files);
    for (const file of times) await utimes(path.join(root, file), RESTORED_TIME, RESTORED_TIME);
    if (variant.repository) {
      runGit(root, ["init", "-q"]);
      runGit(root, ["add", "-A"]);
      runGit(root, ["commit", "-qm", "base"]);
    }
    await run(root, options, reopen);
  } finally {
    reopen();
    clearMemoryCache();
    await rm(root, { recursive: true, force: true });
    await rm(cacheDir, { recursive: true, force: true });
  }
}

type Step = { name: string; change: () => Promise<void>; expected: string[] };

/**
 * Runs each step, then checks that every warm build answers like a cold build and like `expected`, and that a disk
 * cache read by a later process answers the same.
 */
async function checkSteps(
  root: string,
  options: Parameters<typeof buildProjectIndexIncremental>[1],
  reopen: () => void,
  probe: ProbeSites,
  steps: readonly Step[],
): Promise<void> {
  for (const step of steps) {
    await step.change();
    const cold = await coldSnapshot(root, options);
    const expected = await probeAnswers(root, cold, probe);
    expect(expected.gotos, `${step.name}: cold`).toEqual(step.expected);
    if (options?.cache === "disk") {
      // A session saves the detailed graph beside the snapshot, and a later load reads it back when the snapshot
      // identity matches. It must not match the identity of the same bytes under a different resolution.
      reopen();
      const session = createAgentSession({ root, buildOptions: options, freshness: { policy: "manual" } });
      try {
        const label = `${step.name}: session`;
        expect(await probeAnswers(root, await session.loadProject(), probe), label).toEqual(expected);
      } finally {
        session.invalidate();
      }
    }
    const builds = [
      { name: "update", build: buildProjectIndexIncremental },
      { name: "full build", build: buildProjectIndex },
    ];
    for (const { name, build } of builds) {
      reopen();
      const index = await build(root, options);
      const label = `${step.name}: ${name}`;
      expect(await probeAnswers(root, await snapshotOf(root, index), probe), label).toEqual(expected);
      expect(bindings(index, root), label).toEqual(bindings(cold.index, root));
      expect(edges(index, root), label).toEqual(edges(cold.index, root));
    }
  }
}

describe("a same-size manifest edit that restores the modification time", () => {
  /** `crate_b` depends on `crate_a` under a name that the edit changes to `crate_x` and back. */
  const rustFiles = (large: boolean): Record<string, string> => ({
    "a/Cargo.toml": '[package]\nname = "crate_a"\nversion = "0.1.0"\n',
    "a/src/lib.rs": "pub fn greet() {}\n",
    // A same-named declaration of a crate that nothing depends on.
    "c/Cargo.toml": '[package]\nname = "crate_c"\nversion = "0.1.0"\n',
    "c/src/lib.rs": "pub fn greet() {}\n",
    "b/Cargo.toml": large
      ? `[package]\nname = "crate_b"\nversion = "0.1.0"\n[dependencies]\n${padding("head")}crate_a = { path = "../a" }\n${padding("tail")}`
      : '[package]\nname = "crate_b"\nversion = "0.1.0"\n[dependencies]\ncrate_a = { path = "../a" }\n',
    "b/src/main.rs": "use crate_a::greet;\nfn main() { greet(); }\n",
  });
  const rustProbe: ProbeSites = {
    uses: [{ file: "b/src/main.rs", line: 2, token: "greet" }],
    declarations: [
      { file: "a/src/lib.rs", line: 1, token: "greet" },
      { file: "c/src/lib.rs", line: 1, token: "greet" },
    ],
    rename: true,
    newName: "salute",
    detail: true,
  };

  it.each([
    { large: false, outsideSamples: false },
    { large: true, outsideSamples: true },
  ])(
    "reaches a Cargo path dependency's importers (large manifest=$large) like a cold build",
    async ({ large, outsideSamples }) => {
      for (const variant of VARIANTS) {
        await withProject(variant, rustFiles(large), ["b/Cargo.toml"], async (root, options, reopen) => {
          const manifest = path.join(root, "b/Cargo.toml");
          const rename = (from: string, to: string) => () =>
            sameStatEdit(manifest, `${from} = { path = "../a" }`, `${to} = { path = "../a" }`, outsideSamples);
          await checkSteps(root, options, reopen, rustProbe, [
            { name: `${variantName(variant)}: seed`, change: async () => {}, expected: ["a/src/lib.rs:1:8"] },
            {
              name: `${variantName(variant)}: rename the dependency`,
              change: rename("crate_a", "crate_x"),
              expected: ["not_found"],
            },
            {
              name: `${variantName(variant)}: restore the name`,
              change: rename("crate_x", "crate_a"),
              expected: ["a/src/lib.rs:1:8"],
            },
            {
              name: `${variantName(variant)}: rename it again`,
              change: rename("crate_a", "crate_x"),
              expected: ["not_found"],
            },
          ]);
        });
      }
    },
    120_000,
  );

  /** `crate_a` declares its library at `src/core.rs`; the edit points `[lib].path` at the sibling `src/oth_.rs`. */
  it.each([{ large: false }, { large: true }])(
    "reaches a Cargo [lib].path retarget (large manifest=$large) like a cold build",
    async ({ large }) => {
      const libManifest = '[package]\nname = "crate_a"\nversion = "0.1.0"\n[lib]\n';
      const files: Record<string, string> = {
        "a/Cargo.toml": large
          ? `${libManifest}${padding("head")}path = "src/core.rs"\n${padding("tail")}`
          : `${libManifest}path = "src/core.rs"\n`,
        "a/src/core.rs": "pub fn greet() {}\n",
        "a/src/oth_.rs": "pub fn greet() {}\n",
        "a/src/lib.rs": "pub fn greet() {}\n",
        "b/Cargo.toml": '[package]\nname = "crate_b"\nversion = "0.1.0"\n[dependencies]\ncrate_a = { path = "../a" }\n',
        "b/src/main.rs": "use crate_a::greet;\nfn main() { greet(); }\n",
      };
      const probe: ProbeSites = {
        ...rustProbe,
        declarations: ["a/src/core.rs", "a/src/oth_.rs", "a/src/lib.rs"].map((file) => ({
          file,
          line: 1,
          token: "greet",
        })),
      };
      for (const variant of VARIANTS) {
        await withProject(variant, files, ["a/Cargo.toml"], async (root, options, reopen) => {
          const manifest = path.join(root, "a/Cargo.toml");
          const retarget = (from: string, to: string) => () =>
            sameStatEdit(manifest, `path = "src/${from}.rs"`, `path = "src/${to}.rs"`, large);
          await checkSteps(root, options, reopen, probe, [
            { name: `${variantName(variant)}: seed`, change: async () => {}, expected: ["a/src/core.rs:1:8"] },
            {
              name: `${variantName(variant)}: retarget`,
              change: retarget("core", "oth_"),
              expected: ["a/src/oth_.rs:1:8"],
            },
            {
              name: `${variantName(variant)}: retarget back`,
              change: retarget("oth_", "core"),
              expected: ["a/src/core.rs:1:8"],
            },
          ]);
        });
      }
    },
    120_000,
  );

  /** A project-level `Using` that the edit moves between two namespaces that both declare `Helper`. */
  const csharpUsing = (namespace: string): string =>
    `  <ItemGroup>\n    <Using Include="${namespace}.Util" />\n  </ItemGroup>\n`;
  const csharpFiles = (
    manifest: "app/App.csproj" | "Directory.Build.props",
    large: boolean,
  ): Record<string, string> => {
    const comments = (label: string): string => padding(label).replace(/^# (.*)$/gm, "  <!-- $1 -->");
    const body = large ? `${comments("head")}${csharpUsing("Alpha")}${comments("tail")}` : csharpUsing("Alpha");
    const helper = (namespace: string, value: number): string =>
      `namespace ${namespace}.Util\n{\n    public static class Helper\n    {\n        public static int Run() { return ${value}; }\n    }\n}\n`;
    return {
      "app/Alpha.cs": helper("Alpha", 1),
      "app/Bravo.cs": helper("Bravo", 2),
      "app/Program.cs":
        "public class Program\n{\n    public static int Main()\n    {\n        return Helper.Run();\n    }\n}\n",
      "app/App.csproj":
        manifest === "app/App.csproj"
          ? `<Project Sdk="Microsoft.NET.Sdk">\n${body}</Project>\n`
          : '<Project Sdk="Microsoft.NET.Sdk">\n</Project>\n',
      ...(manifest === "Directory.Build.props" ? { "Directory.Build.props": `<Project>\n${body}</Project>\n` } : {}),
    };
  };
  const csharpProbe: ProbeSites = {
    uses: [{ file: "app/Program.cs", line: 5, token: "Helper" }],
    declarations: [
      { file: "app/Alpha.cs", line: 3, token: "Helper" },
      { file: "app/Bravo.cs", line: 3, token: "Helper" },
    ],
    rename: true,
    newName: "Support",
    detail: true,
  };

  it.each(
    (["app/App.csproj", "Directory.Build.props"] as const).flatMap((manifest) =>
      [false, true].map((large) => ({ manifest, large })),
    ),
  )(
    "reaches a C# project Using in $manifest (large manifest=$large) like a cold build",
    async ({ manifest, large }) => {
      for (const variant of VARIANTS) {
        await withProject(variant, csharpFiles(manifest, large), [manifest], async (root, options, reopen) => {
          const target = path.join(root, manifest);
          const move = (from: string, to: string) => () =>
            sameStatEdit(target, `Include="${from}.Util"`, `Include="${to}.Util"`, large);
          await checkSteps(root, options, reopen, csharpProbe, [
            { name: `${variantName(variant)}: seed`, change: async () => {}, expected: ["app/Alpha.cs:3:25"] },
            {
              name: `${variantName(variant)}: move the Using`,
              change: move("Alpha", "Bravo"),
              expected: ["app/Bravo.cs:3:25"],
            },
            {
              name: `${variantName(variant)}: restore the Using`,
              change: move("Bravo", "Alpha"),
              expected: ["app/Alpha.cs:3:25"],
            },
            {
              name: `${variantName(variant)}: move it again`,
              change: move("Alpha", "Bravo"),
              expected: ["app/Bravo.cs:3:25"],
            },
          ]);
        });
      }
    },
    120_000,
  );
});
