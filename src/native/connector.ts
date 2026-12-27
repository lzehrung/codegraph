import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { currentNativeTargetSuffix, readPlatformPackage } from "./binding-loader.js";
import { prepareNativeRuntimeCache } from "./runtime-cache.js";

const native = "@lzehrung/codegraph-native";

function installedDirectory(target: string, wire: number): string | undefined {
  // Start at this installation, never the selected project, NODE_PATH or PATH.
  const entry = fileURLToPath(import.meta.resolve(native));
  const meta = path.dirname(entry);
  const manifest = JSON.parse(fs.readFileSync(path.join(meta, "package.json"), "utf8"));
  if (manifest.name !== native) return;
  const nested = path.join(meta, "node_modules", `${native}-${target}`);
  const directory = fs.existsSync(nested) ? nested : `${meta}-${target}`;
  const main = `index.${target}.node`;
  const entryPath = path.join(directory, main);
  if (!fs.lstatSync(entryPath).isFile()) return;
  const addon = readPlatformPackage(native, target, () => entryPath);
  if (addon.packageVersion !== manifest.version) return;
  const platform = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
  if (platform.connectorWire !== wire || platform.main !== main) return;
  return path.dirname(addon.sourcePath);
}

/** Probe with closed stdin before handing the client's pipes to a compatible executable. */
export function resolveConnector(packageRoot: string, data: string): string | undefined {
  const target = currentNativeTargetSuffix();
  if (!target) return;
  const { connectorTargets, connectorWire } = JSON.parse(fs.readFileSync(data, "utf8"));
  if (!connectorTargets.includes(target)) return;
  const local = path.join(packageRoot, "packages", "codegraph-native");
  const workspace = fs.lstatSync(path.join(local, `index.${target}.node`), { throwIfNoEntry: false })?.isFile();
  const directory = workspace ? local : installedDirectory(target, connectorWire);
  if (!directory) return;
  const windows = process.platform === "win32";
  let binary = path.join(directory, windows ? "codegraph-connector.exe" : "codegraph-connector");
  if (!fs.lstatSync(binary).isFile()) return;
  if (windows) {
    // Never map the npm source file: a running image would lock it during an upgrade.
    const { name, version } = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
    const cached = prepareNativeRuntimeCache({
      sourcePath: binary,
      packageName: name,
      packageVersion: version,
      target,
    });
    if (cached.status === "unavailable") return;
    binary = cached.loadedPath;
  }
  const probe = spawnSync(binary, ["--probe"], { encoding: "utf8", timeout: 5000, windowsHide: true });
  const arch = process.arch === "x64" ? "x86_64" : "aarch64";
  if (probe.status === 0 && probe.stdout.trim() === `${connectorWire}:${arch}`) return binary;
}
