import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { mkTmpDirSync } from "./helpers/filesystem.js";
import { createStdioTransport } from "./helpers/stdio.js";

const cliPath = path.resolve(process.cwd(), "dist", "cli.js");
const bundledCliPath = path.resolve(process.cwd(), "dist", "bin", "cli.js");

/** Project modules under dist/, and Node modules, that load while a CLI entrypoint handles `args`. */
function countDistModulesLoaded(
  args: string[],
  entryPath = cliPath,
): {
  count: number;
  modules: string[];
  nodeModules: string[];
  stdout: string;
  status: number | null;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-eager-modules-"));
  const preloadPath = path.join(dir, "count-dist-modules.mjs");
  fs.writeFileSync(
    preloadPath,
    `import { registerHooks } from "node:module";
const loaded = new Set();
registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && /[/\\\\]dist[/\\\\]/.test(url) && url.endsWith(".js")) {
      loaded.add(url);
    }
    return nextLoad(url, context);
  },
});
process.on("exit", () => {
  console.error(\`MODULE_COUNT=\${loaded.size}\`);
  for (const url of [...loaded].sort()) console.error(\`MODULE=\${url}\`);
  for (const entry of process.moduleLoadList) {
    const name = /^NativeModule (.+)$/.exec(entry)?.[1];
    if (name) console.error(\`NODE_MODULE=\${name}\`);
  }
});
`,
  );

  try {
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(preloadPath).href, entryPath, ...args], {
      windowsHide: true,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_OPTIONS: "",
        HOME: dir,
        USERPROFILE: dir,
        APPDATA: dir,
        LOCALAPPDATA: dir,
        XDG_CONFIG_HOME: dir,
        CODEX_HOME: "",
        CODEGRAPH_NO_UPDATE_CHECK: "1",
      },
    });
    const stderr = result.stderr ?? "";
    const match = /MODULE_COUNT=(\d+)/.exec(stderr);
    if (!match) {
      throw new Error(`Failed to count modules for ${args.join(" ")}. status=${result.status} stderr=${result.stderr}`);
    }
    const modules = [...stderr.matchAll(/^MODULE=(.+)$/gm)].map((entry) => entry[1]!);
    const nodeModules = [...stderr.matchAll(/^NODE_MODULE=(.+)$/gm)].map((entry) => entry[1]!);
    return { count: Number(match[1]), modules, nodeModules, stdout: result.stdout ?? "", status: result.status };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function modulePathEndsWith(moduleUrl: string, suffix: string): boolean {
  return moduleUrl.includes(suffix.replaceAll("\\", "/")) || moduleUrl.includes(suffix.replaceAll("/", "\\"));
}

/**
 * Basenames of heavy command modules that the CLI dispatcher family must keep behind dynamic
 * `import()`. A command may load its own module only when that command runs.
 */
const HEAVY_COMMAND_MODULES = [
  "artifact.js",
  "call-hierarchy.js",
  "chunk.js",
  "config.js",
  "discovery-globs.js",
  "doctor.js",
  "drift.js",
  "duplicates.js",
  "explain.js",
  "explore.js",
  "file.js",
  "git.js",
  "graph-builder.js",
  "graph.js",
  "graph-delta.js",
  "graph-queries.js",
  "grep.js",
  "impact.js",
  "include-roots.js",
  "inspect.js",
  "install.js",
  "lifecycle.js",
  "manifest.js",
  "mcp.js",
  "navigation.js",
  "orient.js",
  "packet.js",
  "project-files.js",
  "refactor-plan.js",
  "rename-preview.js",
  "review.js",
  "search.js",
  "skill.js",
  "sql.js",
  "symbols.js",
  "type-hierarchy.js",
  "windows-process-drain.js",
];

function assertNoHeavyCommandModulesLoaded(modules: string[], exempt: readonly string[] = []): void {
  const exemptSet = new Set(exempt);
  for (const moduleName of HEAVY_COMMAND_MODULES) {
    if (exemptSet.has(moduleName)) continue;
    expect(
      modules.some((url) => modulePathEndsWith(url, `/${moduleName}`)),
      `unexpected eager load of ${moduleName}`,
    ).toBe(false);
  }
}

describe("CLI startup eager module loading", () => {
  it("keeps lightweight CLI commands within the startup module budget", () => {
    const noArgs = countDistModulesLoaded([]);
    expect(noArgs.status).toBe(0);
    expect(noArgs.stdout).toContain("Start here:");
    expect(noArgs.count).toBeLessThan(30);
    assertNoHeavyCommandModulesLoaded(noArgs.modules);

    const version = countDistModulesLoaded(["--version"]);
    expect(version.status).toBe(0);
    expect(version.stdout.trim().length).toBeGreaterThan(0);
    expect(version.count).toBeLessThan(30);
    assertNoHeavyCommandModulesLoaded(version.modules);

    const help = countDistModulesLoaded(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage:");
    expect(help.count).toBeLessThan(30);
    assertNoHeavyCommandModulesLoaded(help.modules);

    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-doctor-folder-"));
    const doctor = countDistModulesLoaded(["doctor", "--json", "--root", folder]);
    fs.rmSync(folder, { recursive: true, force: true });
    expect(doctor.status).toBe(0);
    expect(doctor.stdout).toContain('"package"');
    // Doctor inspects the native addon, which legitimately registers the Windows teardown drain,
    // but not the document-link extractors.
    // The new marker probe is a lightweight path lookup, not the installer or its parsers.
    const markerProbe = doctor.modules.filter((url) => modulePathEndsWith(url, "/installer/skill-paths.js"));
    expect(markerProbe).toHaveLength(1);
    // Looking for `.git` on disk spares projects outside Git a process.
    const gitMarkers = doctor.modules.filter((url) => modulePathEndsWith(url, "/util/repository-anchor.js"));
    expect(gitMarkers).toHaveLength(1);
    // The choice of the engine decides which cache folder it names.
    const engineChoices = doctor.modules.filter((url) => modulePathEndsWith(url, "/engine/choice.js"));
    expect(engineChoices).toHaveLength(1);
    expect(doctor.count - markerProbe.length - gitMarkers.length - engineChoices.length).toBeLessThan(33);
    expect(doctor.modules.some((url) => modulePathEndsWith(url, "/installer/registry.js"))).toBe(false);
    expect(doctor.modules.some((url) => modulePathEndsWith(url, "/installer/refresh-config.js"))).toBe(false);
    // Shared scalar string helpers must not pull AST or collection utilities into doctor startup.
    expect(doctor.modules.some((url) => modulePathEndsWith(url, "/util/strings.js"))).toBe(true);
    expect(doctor.modules.some((url) => modulePathEndsWith(url, "/util/ast.js"))).toBe(false);
    expect(doctor.modules.some((url) => modulePathEndsWith(url, "/util/collections.js"))).toBe(false);
    expect(doctor.modules.some((url) => modulePathEndsWith(url, "/document-links.js"))).toBe(false);
    // Doctor is expected to load its own command module; every other heavy command module must not.
    expect(doctor.modules.some((url) => modulePathEndsWith(url, "/doctor.js"))).toBe(true);
    assertNoHeavyCommandModulesLoaded(doctor.modules, ["doctor.js", "windows-process-drain.js"]);

    // In a project it reads the settings and asks Git for the files, to say which engine reads them. It builds nothing.
    const inProject = countDistModulesLoaded(["doctor", "--json"]);
    expect(inProject.stdout).toContain('"engine"');
    expect(inProject.modules.some((url) => modulePathEndsWith(url, "/indexer/build-index.js"))).toBe(false);
    const listing = ["config.js", "git.js", "project-files.js", "sql.js"];
    assertNoHeavyCommandModulesLoaded(inProject.modules, [...listing, "doctor.js", "windows-process-drain.js"]);
  });
  it("keeps no-argument eager module count within a small factor of --version", () => {
    const noArgs = countDistModulesLoaded([]);
    const version = countDistModulesLoaded(["--version"]);
    expect(noArgs.status).toBe(0);
    expect(version.status).toBe(0);
    // Deterministic contract: bare entry must not load a large multiple of --version modules.
    expect(noArgs.count).toBeLessThanOrEqual(Math.max(version.count * 2, version.count + 10));
    expect(noArgs.count).toBeGreaterThanOrEqual(version.count);
  });

  const bundledFileNames = (loaded: { modules: string[] }) => loaded.modules.map((url) => path.posix.basename(url));

  it.each([[[]], [["--version"]], [["version", "--version", "--json"]], [["--help"]], [["help", "goto"]]])(
    "answers the bundled CLI's %j from the startup file alone",
    (args) => {
      const loaded = countDistModulesLoaded(args, bundledCliPath);
      expect(loaded.status).toBe(0);
      expect(loaded.stdout.trim().length).toBeGreaterThan(0);
      expect(bundledFileNames(loaded)).toEqual(["cli.js"]);
      for (const name of ["http", "http2", "https", "tls", "crypto", "sqlite", "internal/deps/undici/undici"]) {
        expect(loaded.nodeModules, `unexpected load of ${name}`).not.toContain(name);
      }
    },
  );

  it("loads the config schema only for a project that has a config file", () => {
    const root = mkTmpDirSync("codegraph-eager-config-");
    fs.writeFileSync(path.join(root, "main.ts"), "export function start(): void {}\n");
    const loadsSchema = (): boolean => {
      const loaded = countDistModulesLoaded(["goto", "main.ts::start", "--root", root]);
      expect(loaded.stdout).toContain("start");
      return loaded.modules.some((url) => modulePathEndsWith(url, "/config-schema.js"));
    };
    expect(loadsSchema()).toBe(false);
    fs.writeFileSync(path.join(root, "codegraph.config.json"), "{}\n");
    expect(loadsSchema()).toBe(true);
  });

  it("finds the saved search index of a project without loading how caches are located", () => {
    const root = mkTmpDirSync("codegraph-saved-search-");
    const script = path.join(root, "ask.mjs");
    const module = pathToFileURL(path.resolve("dist", "mcp", "stdio-warmup.js")).href;
    fs.writeFileSync(
      script,
      `import { needsStdioWarmup } from ${JSON.stringify(module)};
console.log(await needsStdioWarmup(new Map([["--root", [process.argv[2]]]])));`,
    );
    const cache = path.join(root, ".codegraph", "cache", "index-v1");
    fs.mkdirSync(cache, { recursive: true });

    const missing = countDistModulesLoaded([root], script);
    expect(missing.stdout.trim()).toBe("true");
    expect(missing.count).toBeGreaterThan(1);

    fs.writeFileSync(path.join(cache, "search-v1.sqlite"), "");
    const saved = countDistModulesLoaded([root], script);
    expect(saved.stdout.trim()).toBe("false");
    expect(saved.modules).toEqual([module]);
  });

  it("runs a bundled query from two files, without the modules that only servers and worker pools need", () => {
    const root = mkTmpDirSync("codegraph-eager-query-");
    fs.writeFileSync(path.join(root, "main.ts"), "export function start(): void {}\n");
    const loaded = countDistModulesLoaded(["goto", "main.ts::start", "--root", root], bundledCliPath);
    expect(loaded.status).toBe(0);
    expect(loaded.stdout).toContain("start");
    expect(bundledFileNames(loaded)).toEqual(["cli-commands.js", "cli.js"]);
    for (const name of ["http", "http2", "https", "tls", "internal/deps/undici/undici"]) {
      expect(loaded.nodeModules, `unexpected load of ${name}`).not.toContain(name);
    }
  });

  it("starts the shared stdio owner from the existing CLI bundles, not the compiled module tree", async () => {
    const root = mkTmpDirSync("codegraph-eager-owner-");
    fs.writeFileSync(path.join(root, "main.ts"), "export const area = 42;\n");
    const preload = path.join(root, "observe-owner.mjs");
    const loaded = path.join(root, "owner-modules.txt");
    const dist = pathToFileURL(fs.realpathSync(path.dirname(cliPath))).href;
    fs.writeFileSync(
      preload,
      `import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
if (process.argv[2] === "--codegraph-shared-owner") {
  registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith(${JSON.stringify(`${dist}/`)})) {
        appendFileSync(${JSON.stringify(loaded)}, url + "\\n");
      }
      return nextLoad(url, context);
    },
  });
}
`,
    );
    const env = { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` };
    const client = new Client({ name: "owner-startup-test", version: "1" }, { versionNegotiation: { mode: "legacy" } });
    const transport = createStdioTransport({
      command: process.execPath,
      args: [bundledCliPath, "mcp", "serve", "--stdio", "--root", root, "--no-warmup", "--no-watch"],
      env,
      stderr: "pipe",
    });
    try {
      await client.connect(transport);
      const result = await client.callTool({ name: "get_file", arguments: { file: "main.ts" } });
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.content)).toContain("area");
      const modules = fs.readFileSync(loaded, "utf8").trim().split("\n");
      expect(modules).toEqual([`${dist}/bin/cli.js`, `${dist}/bin/cli-commands.js`]);
    } finally {
      await client.close();
      if (fs.existsSync(path.join(root, ".codegraph", "server.json"))) {
        const stopped = spawnSync(process.execPath, [bundledCliPath, "server", "stop", "--root", root], {
          env,
          encoding: "utf8",
          timeout: 30_000,
          windowsHide: true,
        });
        expect(stopped.status, stopped.stderr).toBe(0);
      }
    }
  }, 90_000);
});
