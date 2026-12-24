import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const defaultRootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function getBundlePaths(rootDir = defaultRootDir) {
  return {
    rootDir,
    entryPoint: path.join(rootDir, "dist", "cli-bootstrap.js"),
    commandsEntryPoint: path.join(rootDir, "dist", "cli", "command-table.js"),
    workerEntryPoint: path.join(rootDir, "dist", "agent", "query-index", "query-index-worker.js"),
    rawQueryWorkerEntryPoint: path.join(rootDir, "dist", "sqlite", "raw-query-worker.js"),
    unbundledCli: path.join(rootDir, "dist", "cli.js"),
    outdir: path.join(rootDir, "dist", "bin"),
    bundledEntry: path.join(rootDir, "dist", "bin", "cli.js"),
    bundledCommands: path.join(rootDir, "dist", "bin", "cli-commands.js"),
    bundledWorker: path.join(rootDir, "dist", "bin", "query-index-worker.js"),
    bundledRawQueryWorker: path.join(rootDir, "dist", "bin", "raw-query-worker.js"),
  };
}

function createRequireBanner() {
  // Some transitive CJS deps still emit bare require("os")-style calls. Provide a
  // real CommonJS require via createRequire so those survive an ESM bundle.
  return [
    "import { createRequire as __codegraphCreateRequire } from 'node:module';",
    "const require = __codegraphCreateRequire(import.meta.url);",
    "",
  ].join("\n");
}

/**
 * Loads the modules that only servers, worker pools and the installer use when their importer runs. A bundle otherwise
 * imports them at the top of the file, for every command: Piscina takes about 17 ms, `jsonc-parser` 12 ms and
 * `node:http` 20 ms, because an ES module import of it also loads undici.
 */
const deferRareImports = {
  name: "codegraph-defer-rare-imports",
  setup(build) {
    const rare = /^(?:piscina|jsonc-parser|(?:node:)?(?:http|https|http2|tls))$/;
    build.onResolve({ filter: rare }, ({ path: specifier, kind }) =>
      kind === "import-statement" ? { path: specifier, namespace: "deferred-import" } : undefined,
    );
    build.onLoad({ filter: rare, namespace: "deferred-import" }, ({ path: specifier }) => ({
      contents: `module.exports = require(${JSON.stringify(specifier)});`,
      loader: "js",
    }));
  },
};

/** Leaves the startup code's one import of the commands as an import of their own bundle. */
const importBundledCommands = {
  name: "codegraph-import-bundled-commands",
  setup(build) {
    build.onResolve({ filter: /\/command-table\.js$/ }, () => ({ path: "./cli-commands.js", external: true }));
  },
};

export async function bundleCli({ rootDir = defaultRootDir, logLevel = "warning" } = {}) {
  const paths = getBundlePaths(rootDir);
  for (const [label, input] of [
    ["CLI", paths.entryPoint],
    ["CLI command", paths.commandsEntryPoint],
    ["query worker", paths.workerEntryPoint],
    ["raw SQLite worker", paths.rawQueryWorkerEntryPoint],
  ]) {
    if (!fs.existsSync(input)) throw new Error(`Missing ${label} build input: ${input}. Run tsc before bundling.`);
  }

  fs.rmSync(paths.outdir, { recursive: true, force: true });
  fs.mkdirSync(paths.outdir, { recursive: true });

  const shared = {
    bundle: true,
    platform: "node",
    format: "esm",
    splitting: false,
    outdir: paths.outdir,
    entryNames: "[name]",
    // Keep piscina external: its constructor does resolve(__dirname, "worker.js"), and an
    // import.meta.url banner __dirname would point at dist/bin where that sibling file is not
    // shipped. Leaving the package on disk (as with jsonc-parser) preserves real CJS __dirname.
    external: ["node:*", "@lzehrung/codegraph-native", "jsonc-parser", "piscina"],
    banner: {
      js: createRequireBanner(),
    },
    logLevel,
    write: true,
    metafile: true,
  };
  const workers = await esbuild.build({
    ...shared,
    entryPoints: {
      "query-index-worker": paths.workerEntryPoint,
      "raw-query-worker": paths.rawQueryWorkerEntryPoint,
    },
  });
  const commands = await esbuild.build({
    ...shared,
    entryPoints: { "cli-commands": paths.commandsEntryPoint },
    plugins: [deferRareImports],
    // Every command reads this whole file. Without its comments it is smaller and plain ASCII, which V8 stores in half
    // the memory. Names stay, and short lines keep the positions in a stack trace useful.
    minifyWhitespace: true,
    lineLimit: 200,
  });
  const bundleId = createHash("sha256").update(fs.readFileSync(paths.bundledCommands)).digest("hex").slice(0, 12);
  const startup = await esbuild.build({
    ...shared,
    entryPoints: { cli: paths.entryPoint },
    plugins: [importBundledCommands],
    define: { __CODEGRAPH_BUNDLE_ID__: JSON.stringify(bundleId) },
  });

  const outputFiles = [workers, commands, startup].flatMap(({ metafile }) => Object.keys(metafile.outputs)).sort();
  const expectedOutputs = [paths.bundledEntry, paths.bundledCommands, paths.bundledWorker, paths.bundledRawQueryWorker];
  const unexpectedOutputs = outputFiles.filter((file) => !expectedOutputs.includes(path.resolve(file)));
  if (unexpectedOutputs.length) {
    throw new Error(
      `CLI bundle emitted non-entry chunks that can break long-lived MCP processes during upgrades: ${unexpectedOutputs.join(", ")}`,
    );
  }
  for (const output of expectedOutputs) {
    if (!fs.existsSync(output)) throw new Error(`Bundled CLI file was not written: ${output}`);
  }

  return {
    ...paths,
    bundleId,
    outputFiles,
    metafiles: { commands: commands.metafile, startup: startup.metafile },
  };
}

function runNode(entry, args, { cwd = defaultRootDir, env = process.env } = {}) {
  return spawnSync(process.execPath, [entry, ...args], {
    windowsHide: true,
    cwd,
    encoding: "utf8",
    env,
    maxBuffer: 32 * 1024 * 1024,
  });
}

export async function verifyBundledCli({ rootDir = defaultRootDir } = {}) {
  const { bundledEntry, unbundledCli } = getBundlePaths(rootDir);
  if (!fs.existsSync(bundledEntry)) {
    throw new Error(`Bundled CLI entry missing: ${bundledEntry}`);
  }

  const version = runNode(bundledEntry, ["--version"], { cwd: rootDir });
  if (version.status !== 0) {
    throw new Error(`Bundled --version failed:\n${version.stderr || version.stdout}`);
  }

  const unbundledVersion = runNode(unbundledCli, ["--version"], { cwd: rootDir });
  if (unbundledVersion.status !== 0) {
    throw new Error(`Unbundled --version failed:\n${unbundledVersion.stderr || unbundledVersion.stdout}`);
  }
  if (version.stdout !== unbundledVersion.stdout) {
    throw new Error(
      `Bundled --version output differed from unbundled.\nBundled: ${JSON.stringify(version.stdout)}\nUnbundled: ${JSON.stringify(unbundledVersion.stdout)}`,
    );
  }

  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-bundle-smoke-"));
  try {
    fs.writeFileSync(path.join(fixtureRoot, "package.json"), JSON.stringify({ name: "bundle-smoke", type: "module" }));
    fs.mkdirSync(path.join(fixtureRoot, "src"), { recursive: true });
    fs.writeFileSync(path.join(fixtureRoot, "src", "index.ts"), "export const value = 1;\n");

    const bundledOrient = runNode(bundledEntry, ["orient", "--root", fixtureRoot, "--budget", "small", "--json"], {
      cwd: rootDir,
    });
    if (bundledOrient.status !== 0) {
      throw new Error(`Bundled orient smoke failed:\n${bundledOrient.stderr || bundledOrient.stdout}`);
    }

    const unbundledOrient = runNode(unbundledCli, ["orient", "--root", fixtureRoot, "--budget", "small", "--json"], {
      cwd: rootDir,
    });
    if (unbundledOrient.status !== 0) {
      throw new Error(`Unbundled orient smoke failed:\n${unbundledOrient.stderr || unbundledOrient.stdout}`);
    }
    if (bundledOrient.stdout !== unbundledOrient.stdout) {
      throw new Error("Bundled orient --json output differed from unbundled for the smoke fixture.");
    }

    const installEnv = {
      ...process.env,
      HOME: fixtureRoot,
      USERPROFILE: fixtureRoot,
      XDG_CONFIG_HOME: path.join(fixtureRoot, ".config"),
    };
    const bundledInstall = runNode(bundledEntry, ["install", "--target", "cursor", "--dry-run", "--json"], {
      cwd: rootDir,
      env: installEnv,
    });
    if (bundledInstall.status !== 0) {
      throw new Error(`Bundled install smoke failed:\n${bundledInstall.stderr || bundledInstall.stdout}`);
    }
    const installResult = JSON.parse(bundledInstall.stdout);
    if (!installResult.dryRun || !installResult.targets?.includes("cursor")) {
      throw new Error("Bundled install smoke returned an invalid dry-run result.");
    }
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }

  return {
    version: version.stdout.trim(),
    bundledEntry: pathToFileURL(bundledEntry).href,
  };
}
