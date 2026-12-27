import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatScalar } from "./pretty.js";
import { hasInstalledClientMarker, type SkillInstallAgent } from "../installer/skill-paths.js";
import { resolveCacheLocation } from "../indexer/build-cache/location.js";
import {
  isNativeTreeSitterAvailable,
  getNativeBindingOrigin,
  getNativeTreeSitterLoadError,
  getNativeTreeSitterSupportedLanguageIds,
} from "../native/tree-sitter-native.js";
import { GRAPH_ONLY_LANGUAGE_IDS } from "../document-links/language-ids.js";
import {
  formatUpdateNotice,
  getCodegraphPackageIdentity,
  isCodegraphUpdateCheckEnabled,
  normalizePathForDisplay,
  pathExists,
  type CodegraphPackageIdentity,
  type CodegraphUpdateNotice,
} from "../util/package-info.js";
import { isPlainRecord } from "../util/guards.js";
import type { NativeBindingOrigin } from "../native/contracts.js";
import { captureCodegraphRuntimeIdentity, createInstalledVersionChecker } from "../runtime-identity.js";
import { directoryListingPath, isOutsideRelativePath } from "../util/paths.js";
import { findRepositoryAnchor, hasProjectManifest } from "../util/repository-anchor.js";
import { compareStrings } from "../util/strings.js";
import type { DoctorEngineReport, EngineReason } from "./doctor-engine.js";
import type { RegisteredMcpVersionDrift } from "./server-registry.js";

type IndexedArtifactReport = {
  type: "jsonGraph" | "sqliteGraph" | "diskCache" | "artifactBundle" | "unknown";
  path: string;
  exists: boolean;
  details?: Record<string, string | number | boolean>;
};

export type DoctorNativeOriginReport = NativeBindingOrigin & {
  updateSafeForCurrentProcess: boolean;
};

export type DoctorNativeUpdateReport = {
  staleRetirementPaths: string[];
  restartRequired: boolean;
  runningVersion?: string;
  installedVersion?: string;
  reason?: string;
};
export type DoctorReport = {
  package: CodegraphPackageIdentity;
  updateNotice?: CodegraphUpdateNotice;
  mcpVersionDrift?: RegisteredMcpVersionDrift;
  installerRefresh?: { targets: SkillInstallAgent[]; command: "codegraph install --refresh" };
  native: {
    available: boolean;
    loadError?: string;
    supportedLanguageIds: string[];
    graphOnlyLanguageIds: string[];
    origin?: DoctorNativeOriginReport;
    update?: DoctorNativeUpdateReport;
  };
  cache: {
    path: string;
    anchor: string;
    layer: string;
  };
  /** Only for a project: a folder in a repository, or one with an index. */
  engine?: DoctorEngineReport;
  indexArtifact?: IndexedArtifactReport;
};

function statIfExists(filePath: string): fs.Stats | null {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function readArtifactManifest(dirPath: string): { artifacts: Record<string, string> } | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dirPath, "manifest.json"), "utf8"));
    if (!isPlainRecord(parsed)) return null;
    if (parsed.schemaVersion !== 1 || parsed.graphJsonSchema !== "codegraph.graph-json") return null;
    if (!isPlainRecord(parsed.artifacts)) return null;
    const artifacts: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed.artifacts)) {
      if (typeof value === "string") artifacts[key] = value;
    }
    return { artifacts };
  } catch {
    return null;
  }
}

function detectIndexedArtifactType(filePath: string, stats: fs.Stats | null): IndexedArtifactReport["type"] {
  if (stats?.isDirectory() && readArtifactManifest(filePath)) {
    return "artifactBundle";
  }
  const normalized = normalizePathForDisplay(filePath).toLowerCase();
  if (
    normalized.endsWith("/.codegraph/cache") ||
    normalized.includes("/.codegraph/cache/") ||
    normalized.endsWith("/.codegraph-cache") ||
    normalized.includes("/.codegraph-cache/")
  ) {
    return "diskCache";
  }
  if (normalized.endsWith("/codegraph.json") || normalized.endsWith(".json")) {
    return "jsonGraph";
  }
  if (normalized.endsWith("/graph.sqlite") || normalized.endsWith(".sqlite")) {
    return "sqliteGraph";
  }
  return "unknown";
}

function buildIndexedArtifactReport(indexPath: string): IndexedArtifactReport {
  const resolvedPath = path.resolve(indexPath);
  const stats = statIfExists(resolvedPath);
  const type = detectIndexedArtifactType(resolvedPath, stats);
  const diskCacheDir =
    type === "diskCache" && stats && !stats.isDirectory() && path.basename(resolvedPath) === "manifest.json"
      ? path.dirname(resolvedPath)
      : resolvedPath;
  const artifactManifest = type === "artifactBundle" ? readArtifactManifest(resolvedPath) : null;
  let details:
    | {
        manifestPresent: boolean;
        sqlitePresent: boolean;
      }
    | {
        manifestPresent: boolean;
        sqlitePresent: boolean;
        graphJsonPresent: boolean;
        reportPresent: boolean;
        questionsPresent: boolean;
      }
    | {
        sizeBytes: number;
        isDirectory: boolean;
      }
    | undefined;
  if (stats && type === "diskCache") {
    details = {
      manifestPresent: pathExists(path.join(diskCacheDir, "manifest.json")),
      sqlitePresent: pathExists(path.join(diskCacheDir, "index-cache.sqlite")),
    };
  } else if (stats && artifactManifest) {
    details = {
      manifestPresent: true,
      sqlitePresent: artifactPresent(resolvedPath, artifactManifest.artifacts.sqlite),
      graphJsonPresent: artifactPresent(resolvedPath, artifactManifest.artifacts.graphJson),
      reportPresent: artifactPresent(resolvedPath, artifactManifest.artifacts.report),
      questionsPresent: artifactPresent(resolvedPath, artifactManifest.artifacts.questions),
    };
  } else if (stats) {
    details = { sizeBytes: stats.size, isDirectory: stats.isDirectory() };
  }
  return {
    type,
    path: normalizePathForDisplay(resolvedPath),
    exists: !!stats,
    ...(details ? { details } : {}),
  };
}

function artifactPresent(dirPath: string, fileName: string | undefined): boolean {
  if (typeof fileName !== "string" || fileName.trim() === "" || path.isAbsolute(fileName)) return false;
  const artifactPath = path.resolve(dirPath, fileName);
  const bundleRoot = path.resolve(dirPath);
  const relativePath = path.relative(bundleRoot, artifactPath);
  if (relativePath === "" || isOutsideRelativePath(relativePath)) return false;
  return pathExists(artifactPath);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isPlainRecord(value) ? value : undefined;
}

function registeredGraphOnlyLanguageIds(): string[] {
  return [...GRAPH_ONLY_LANGUAGE_IDS].sort((left, right) => compareStrings(left, right));
}

function readField(record: Record<string, unknown> | undefined, key: string): unknown {
  return record?.[key];
}

function pushSection(lines: string[], title: string, body: readonly string[]): void {
  lines.push(`${title}:`);
  if (!body.length) {
    lines.push("  (none)");
    return;
  }
  for (const line of body) {
    lines.push(`  ${line}`);
  }
}

function formatLabeledFields(fields: ReadonlyArray<readonly [string, unknown]>): string[] {
  const lines: string[] = [];
  for (const [label, value] of fields) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      lines.push(`${label}:`);
      if (!value.length) {
        lines.push("  (none)");
        continue;
      }
      for (const item of value) {
        lines.push(`  - ${formatScalar(item)}`);
      }
      continue;
    }
    lines.push(`${label}: ${formatScalar(value)}`);
  }
  return lines;
}

function pushNestedSection(body: string[], title: string, nestedBody: readonly string[]): void {
  body.push(`${title}:`);
  if (!nestedBody.length) {
    body.push("  (none)");
    return;
  }
  for (const line of nestedBody) {
    body.push(`  ${line}`);
  }
}

const ENGINE_REASONS: Readonly<Record<EngineReason, string>> = {
  "unported-family": "not in the Rust engine",
  "shared-family": "the project has Vue, Svelte or Astro files",
  "resolver-options": "graph.resolutionHints is set",
  "addon-unavailable": "the native addon has no matching Rust engine",
};

/** One line for each engine and reason, with the language families that it holds for. */
function engineLines({ families, error }: DoctorEngineReport): string[] {
  if (error) return [`Error: ${error}`];
  // The languages of the Rust engine come first, and those that it never reads come last.
  const place = ([family, { engine, reason }]: [string, DoctorEngineReport["families"][string]]) =>
    `${engine} ${reason ?? ""} ${family}`;
  const rows = Object.entries(families).sort((left, right) => compareStrings(place(left), place(right)));
  const byLabel = Map.groupBy(rows, ([, { engine, reason }]) => {
    if (engine === "rust") return "Rust";
    return `TypeScript (${reason ? ENGINE_REASONS[reason] : "CODEGRAPH_ENGINE asks for it"})`;
  });
  return Array.from(byLabel, ([label, rows]) => `${label}: ${rows.map(([family]) => family).join(", ")}`);
}

/** Pretty formatter for `codegraph doctor`. Stable Package/Cache/Native(+Origin/Update) nesting matches JSON. */
export function formatDoctorSummary(report: DoctorReport): string {
  const lines: string[] = [];
  const pkg = asRecord(report.package);
  const packageBody = formatLabeledFields([
    ["Name", readField(pkg, "name")],
    ["Version", readField(pkg, "version")],
    ["Package root", readField(pkg, "packageRoot")],
  ]);
  if (report.updateNotice) packageBody.push(formatUpdateNotice(report.updateNotice));
  pushSection(lines, "Package", packageBody);
  if (report.mcpVersionDrift) {
    const { kind, cliVersion, serverVersion } = report.mcpVersionDrift;
    const service = kind === "shared-owner" ? "MCP shared owner" : "MCP server";
    lines.push(
      `MCP version drift: the project registry reports ${service} ${serverVersion}; the CLI is ${cliVersion}. Check codegraph server status before restarting.`,
    );
  }
  if (report.installerRefresh) {
    const { targets, command } = report.installerRefresh;
    lines.push(`Agent integration updates available for ${targets.join(", ")}. Preview with ${command}.`);
  }

  const cache = asRecord(report.cache);
  pushSection(
    lines,
    "Cache",
    formatLabeledFields([
      ["Path", readField(cache, "path")],
      ["Anchor", readField(cache, "anchor")],
      ["Layer", readField(cache, "layer")],
    ]),
  );
  if (report.engine) pushSection(lines, "Engine", engineLines(report.engine));

  const native = asRecord(report.native);
  const supportedLanguageIds = readField(native, "supportedLanguageIds");
  const graphOnlyLanguageIds = readField(native, "graphOnlyLanguageIds");
  const nativeBody = formatLabeledFields([
    ["Available", readField(native, "available")],
    ["Load error", readField(native, "loadError")],
    ["Native grammar language ids", Array.isArray(supportedLanguageIds) ? supportedLanguageIds : undefined],
    ["Graph-only language ids", Array.isArray(graphOnlyLanguageIds) ? graphOnlyLanguageIds : undefined],
  ]);

  const origin = asRecord(readField(native, "origin"));
  pushNestedSection(
    nativeBody,
    "Origin",
    origin
      ? formatLabeledFields([
          ["Mode", readField(origin, "mode")],
          ["Package name", readField(origin, "packageName")],
          ["Target", readField(origin, "target")],
          ["Source path", readField(origin, "sourcePath")],
          ["Loaded path", readField(origin, "loadedPath")],
          ["Update safe for current process", readField(origin, "updateSafeForCurrentProcess")],
        ])
      : [],
  );

  const update = asRecord(readField(native, "update"));
  const staleRetirementPaths = readField(update, "staleRetirementPaths");
  pushNestedSection(
    nativeBody,
    "Update",
    update
      ? formatLabeledFields([
          ["Stale retirement paths", Array.isArray(staleRetirementPaths) ? staleRetirementPaths : []],
          ["Restart required", readField(update, "restartRequired")],
          ["Running version", readField(update, "runningVersion")],
          ["Installed version", readField(update, "installedVersion")],
          ["Reason", readField(update, "reason")],
        ])
      : [],
  );

  pushSection(lines, "Native", nativeBody);

  if (report.indexArtifact !== undefined) {
    const artifact = asRecord(report.indexArtifact);
    const artifactLines = formatLabeledFields([
      ["Type", readField(artifact, "type")],
      ["Path", readField(artifact, "path")],
      ["Exists", readField(artifact, "exists")],
    ]);
    const details = asRecord(readField(artifact, "details"));
    if (details) {
      for (const [key, value] of Object.entries(details)) {
        const label = key
          .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
          .replace(/[_-]+/g, " ")
          .toLowerCase();
        const titled = `${label.charAt(0).toUpperCase()}${label.slice(1)}`;
        artifactLines.push(`${titled}: ${formatScalar(value)}`);
      }
    }
    pushSection(lines, "Index artifact", artifactLines);
  }

  return lines.join("\n");
}

export function findStaleNpmRetirementPaths(packageRoot: string, limit = 20): string[] {
  const resolvedPackageRoot = path.resolve(packageRoot);
  const scopeDirectory = path.dirname(resolvedPackageRoot);
  if (path.basename(resolvedPackageRoot) !== "codegraph" || path.basename(scopeDirectory) !== "@lzehrung") return [];

  try {
    return fs
      .readdirSync(directoryListingPath(scopeDirectory), { withFileTypes: true })
      .filter(
        (entry) => /^\.codegraph-[A-Za-z0-9_-]+$/.test(entry.name) && (entry.isDirectory() || entry.isSymbolicLink()),
      )
      .map((entry) => normalizePathForDisplay(path.join(scopeDirectory, entry.name)))
      .sort()
      .slice(0, Math.max(0, limit));
  } catch {
    return [];
  }
}
/**
 * Best-effort, dependency-light read of `cache.location`, mirroring `loadCodegraphConfig`'s
 * project-over-user precedence without importing `../config.js` (which pulls in zod and the
 * full config schema): doctor is a fast, low-dependency health check, and the eager
 * dist-module-loading budget in `cli-startup-eager-modules.test.ts` enforces that. Malformed or
 * missing config is silently ignored; the fuller schema validation still applies to real builds.
 */
function isValidCacheLocationValue(location: string): boolean {
  return location === "project" || location === "repo" || location === "user" || path.isAbsolute(location);
}

function readCacheLocationField(configPath: string): string | undefined {
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw) as { cache?: { location?: unknown } };
    const location = parsed.cache?.location;
    if (typeof location !== "string") return undefined;
    const trimmed = location.trim();
    return trimmed && isValidCacheLocationValue(trimmed) ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function readUserCacheLocation(): string | undefined {
  const configRoot =
    process.platform === "win32"
      ? process.env.APPDATA?.trim() || path.join(os.homedir(), "AppData", "Roaming")
      : process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
  return readCacheLocationField(path.join(configRoot, "codegraph", "config.json"));
}

function readEffectiveCacheLocation(root: string): string | undefined {
  return readCacheLocationField(path.join(root, "codegraph.config.json")) ?? readUserCacheLocation();
}

export function buildDoctorReport(indexPath?: string, root = process.cwd()): DoctorReport {
  const packageIdentity = getCodegraphPackageIdentity();
  const loadError = getNativeTreeSitterLoadError();
  const origin = getNativeBindingOrigin();
  const runtimeIdentity = captureCodegraphRuntimeIdentity(origin);
  const update = createInstalledVersionChecker(runtimeIdentity, { warn: () => undefined }).check(true);
  const cacheLocation = readEffectiveCacheLocation(root);
  const cacheResolution = resolveCacheLocation(root, cacheLocation ? { cacheLocation } : undefined);
  return {
    package: packageIdentity,
    cache: {
      path: normalizePathForDisplay(cacheResolution.path),
      anchor: normalizePathForDisplay(cacheResolution.anchor),
      layer: cacheResolution.layer,
    },
    native: {
      available: isNativeTreeSitterAvailable(),
      ...(loadError ? { loadError: String(loadError) } : {}),
      supportedLanguageIds: getNativeTreeSitterSupportedLanguageIds(),
      graphOnlyLanguageIds: registeredGraphOnlyLanguageIds(),
      ...(origin
        ? {
            origin: {
              ...origin,
              updateSafeForCurrentProcess: origin.mode !== "package",
            },
          }
        : {}),
      update: {
        staleRetirementPaths: findStaleNpmRetirementPaths(packageIdentity.packageRoot),
        restartRequired: update.restartRequired,
        runningVersion: update.runningVersion,
        ...(update.installedVersion ? { installedVersion: update.installedVersion } : {}),
        ...(update.reason ? { reason: update.reason } : {}),
      },
    },
    ...(indexPath ? { indexArtifact: buildIndexedArtifactReport(indexPath) } : {}),
  };
}

export async function buildDoctorCommandReport(root: string, indexPath?: string): Promise<DoctorReport> {
  const report = buildDoctorReport(indexPath, root);
  const runningVersion = report.native.update?.runningVersion ?? report.package.version;
  // Select optional diagnostic modules at runtime to preserve the lightweight doctor startup path.
  const releaseCheck = isCodegraphUpdateCheckEnabled()
    ? import("../update-notice.js").then(({ checkForUpdate }) => checkForUpdate(report.package))
    : undefined;
  const registryCheck = pathExists(path.join(root, ".codegraph", "server.json"))
    ? import("./server-registry.js").then(({ readRegisteredMcpVersionDrift }) =>
        readRegisteredMcpVersionDrift(root, runningVersion),
      )
    : undefined;
  const installerCheck = hasInstalledClientMarker()
    ? import("../installer/registry.js")
        .then(({ refreshCodegraphTargets }) => refreshCodegraphTargets())
        .then(({ changes }) => [
          ...new Set(changes.filter((change) => change.action === "update").map(({ target }) => target)),
        ])
    : undefined;
  const hasIndex = pathExists(path.join(report.cache.path, "manifest.json"));
  const engineCheck =
    hasIndex || findRepositoryAnchor(root).layer !== "project" || hasProjectManifest(root)
      ? import("./doctor-engine.js").then(({ readProjectEngines }) => readProjectEngines(root))
      : undefined;
  const [updateNotice, mcpVersionDrift, refreshTargets, engine] = await Promise.all([
    releaseCheck,
    registryCheck,
    installerCheck,
    engineCheck,
  ]);
  if (engine) report.engine = engine;
  if (updateNotice) report.updateNotice = updateNotice;
  if (mcpVersionDrift) report.mcpVersionDrift = mcpVersionDrift;
  if (refreshTargets?.length) {
    report.installerRefresh = { targets: refreshTargets, command: "codegraph install --refresh" };
  }
  return report;
}
