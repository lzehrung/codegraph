import { createHash, randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { applyEdits, modify, parse as parseJsonc, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { getSkillTargetDirForAgent, INSTALL_MARKER_FILENAME, type SkillInstallAgent } from "./skill-paths.js";
import { getCodegraphPackageRoot, normalizePathForDisplay, pathExists } from "../util/package-info.js";
import { isFileSystemErrorCode } from "../util/errors.js";
import { isPlainRecord } from "../util/guards.js";
import {
  installerKernelLockPath,
  opencodeConfigHome,
  waitForInstallerLockRetry,
  withInstallerLeaseLock,
  withInstallerTransactionLocks,
} from "./locks.js";
import {
  differingFields,
  jsoncFormattingOptions,
  OPENCODE_ENTRY,
  OPENCODE_LEGACY_ENTRY,
  planJsonConfigRefresh,
  skipEditedFields,
  type ConfigForm,
  type ConfigRefresh,
  type ConfigValue,
  type OwnedFieldDiff,
} from "./refresh-config.js";

export type InstallTargetId = SkillInstallAgent;

export type TargetDetection = {
  detected: boolean;
  reason: string;
  configPath?: string;
  skillTargetDir: string;
};

export type InstallOptions = {
  targetIds?: InstallTargetId[];
  yes?: boolean;
  dryRun?: boolean;
  force?: boolean;
  homeDir?: string;
  env?: Record<string, string | undefined>;
};

export type PrintConfigOptions = {
  targetId: InstallTargetId;
  homeDir?: string;
  env?: Record<string, string | undefined>;
};

export type UninstallOptions = InstallOptions;

export type InstallChange = {
  target: InstallTargetId;
  action: "create" | "update" | "delete" | "unchanged";
  path: string;
  dryRun: boolean;
};

type RefreshOutcome =
  | { action: "unchanged" | "not-installed" }
  | { action: "update"; diff: OwnedFieldDiff[] }
  | { action: "skipped"; fields: string[]; remedy: string };

export type RefreshChange = Omit<InstallChange, "action"> & RefreshOutcome;

type RecordedConfig = { path: string; form: string };
type InstallMarker = { skillSha?: string; config?: RecordedConfig | null };

export type RefreshResult = {
  dryRun: boolean;
  targets: InstallTargetId[];
  changes: RefreshChange[];
};

export type InstallerCollisionKind = "user-owned-codegraph-entry" | "user-owned-codegraph-table" | "user-owned-skill";

export type InstallerCollision = {
  target: InstallTargetId;
  path: string;
  kind: InstallerCollisionKind;
};

export class InstallerCollisionError extends Error {
  readonly code = "installer-config-collision";
  readonly conflicts: readonly InstallerCollision[];

  constructor(conflicts: readonly InstallerCollision[]) {
    let message =
      `Codegraph installer found ${conflicts.length} user-owned configuration collisions. ` +
      "Resolve or rename the existing Codegraph entries before retrying.";
    const conflict = conflicts.length === 1 ? conflicts[0] : undefined;
    if (conflict) {
      if (conflict.kind === "user-owned-skill") {
        message =
          `User-owned skill already exists at ${conflict.path}. ` +
          "Re-run with --force to overwrite, or move that file aside before retrying.";
      } else {
        const entryType = conflict.kind === "user-owned-codegraph-table" ? "table" : "entry";
        message = `User-owned Codegraph MCP ${entryType} already exists. Remove or rename that entry before retrying.`;
      }
    } else {
      const skillPaths = conflicts
        .filter((candidate) => candidate.kind === "user-owned-skill")
        .map((candidate) => candidate.path);
      if (skillPaths.length) {
        message +=
          ` User-owned skill files exist at ${skillPaths.join(", ")}. ` +
          "Re-run with --force to overwrite them, or move those files aside before retrying.";
      }
    }
    super(message);
    this.name = "InstallerCollisionError";
    this.conflicts = conflicts;
  }
}

export type InstallResult = {
  installed: boolean;
  verified: boolean;
  dryRun: boolean;
  targets: InstallTargetId[];
  changes: InstallChange[];
};

export type UninstallResult = {
  uninstalled: boolean;
  dryRun: boolean;
  targets: InstallTargetId[];
  changes: InstallChange[];
};

export type InstallTarget = {
  id: InstallTargetId;
  label: string;
  detect(options?: InstallOptions): Promise<TargetDetection>;
  printConfig(options?: PrintConfigOptions): string;
  install(options?: InstallOptions): Promise<InstallResult>;
  uninstall(options?: UninstallOptions): Promise<UninstallResult>;
};

type ConfigKind =
  | "toml-block"
  | "json-mcp-servers"
  | "json-mcp-servers-no-type"
  | "json-opencode-mcp"
  | "json-kilo-mcp"
  | "skill-only";

type TargetDefinition = {
  id: InstallTargetId;
  label: string;
  kind: ConfigKind;
  configPath?: (settings: InstallerSettings) => string;
};

type InstallerSettings = {
  homeDir: string;
  env: Record<string, string | undefined>;
};

type JsonRecord = Record<string, unknown>;
type InstallerFileRole = "config" | "marker" | "skill";

type InstallFileSnapshot = {
  bytes: Buffer | null;
  mode: number | null;
};

type PlannedInstallFile = {
  target: InstallTargetId;
  role: InstallerFileRole;
  path: string;
  root: string;
  content: Buffer | null;
  snapshot: InstallFileSnapshot;
  change: InstallChange;
};

type InstallPlan = {
  files: readonly PlannedInstallFile[];
  changes: readonly InstallChange[];
};

type CodexTomlBlock = {
  beginIndex: number;
  endIndex: number;
};

const TARGET_DEFINITIONS: TargetDefinition[] = [
  {
    id: "codex",
    label: "Codex CLI",
    kind: "toml-block",
    configPath: ({ homeDir }) => path.join(homeDir, ".codex", "config.toml"),
  },
  {
    id: "claude",
    label: "Claude Code",
    kind: "json-mcp-servers",
    configPath: ({ homeDir }) => path.join(homeDir, ".claude", "mcp.json"),
  },
  {
    id: "cursor",
    label: "Cursor",
    kind: "json-mcp-servers",
    configPath: ({ homeDir }) => path.join(homeDir, ".cursor", "mcp.json"),
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    kind: "json-mcp-servers",
    configPath: ({ homeDir }) => path.join(homeDir, ".gemini", "settings.json"),
  },
  {
    id: "opencode",
    label: "OpenCode",
    kind: "json-opencode-mcp",
    configPath: (settings) => path.join(opencodeConfigHome(settings), "opencode", "opencode.json"),
  },
  {
    id: "omp",
    label: "Oh My Pi",
    kind: "json-mcp-servers-no-type",
    configPath: ({ homeDir }) => path.join(homeDir, ".omp", "agent", "mcp.json"),
  },
  {
    id: "kilo",
    label: "Kilo Code",
    kind: "json-kilo-mcp",
    configPath: (settings) => path.join(opencodeConfigHome(settings), "kilo", "kilo.jsonc"),
  },
  {
    id: "agents",
    label: "Agents skill directory",
    kind: "skill-only",
  },
];

const CODEGRAPH_TOML_MARKER_BEGIN = "# >>> codegraph mcp >>>";
const CODEGRAPH_TOML_MARKER_END = "# <<< codegraph mcp <<<";
const DEFAULT_TARGET_IDS = TARGET_DEFINITIONS.map((target) => target.id);

export function listInstallTargets(): InstallTarget[] {
  return TARGET_DEFINITIONS.map(createInstallTarget);
}

export function parseInstallTargetIds(rawValue: string | undefined): InstallTargetId[] | undefined {
  if (rawValue === undefined) return undefined;
  const ids: InstallTargetId[] = [];
  for (const part of rawValue.split(",")) {
    const value = part.trim();
    if (!value) continue;
    ids.push(parseInstallTargetId(value));
  }
  if (!ids.length) {
    throw new Error("--target must name at least one install target.");
  }
  return [...new Set(ids)];
}

export function parseInstallTargetId(value: string): InstallTargetId {
  if (isInstallTargetId(value)) return value;
  throw new Error(`Unknown install target "${value}". Expected ${DEFAULT_TARGET_IDS.join(", ")}.`);
}

export async function detectInstallTargets(options: InstallOptions = {}): Promise<TargetDetection[]> {
  return await Promise.all(listInstallTargets().map(async (target) => await target.detect(options)));
}

export function printInstallConfig(options: PrintConfigOptions): string {
  const target = createInstallTarget(definitionForTarget(options.targetId));
  return target.printConfig(options);
}

export async function installCodegraphTargets(options: InstallOptions = {}): Promise<InstallResult> {
  assertWriteAllowed(options);
  const targets = await resolveRequestedTargets(options);
  return await installDefinitions(
    targets.map((target) => definitionForTarget(target.id)),
    options,
  );
}

export async function uninstallCodegraphTargets(options: UninstallOptions = {}): Promise<UninstallResult> {
  assertWriteAllowed(options);
  const targets = await resolveRequestedTargets(options);
  return await uninstallDefinitions(
    targets.map((target) => definitionForTarget(target.id)),
    options,
  );
}

export async function refreshCodegraphTargets(options: Omit<InstallOptions, "force"> = {}): Promise<RefreshResult> {
  const settings = installerSettings(options);
  const dryRun = options.dryRun || !options.yes;
  const refresh = async (): Promise<RefreshResult> => {
    const targets = await resolveRequestedTargets(options);
    const definitions = targets.map((target) => definitionForTarget(target.id));
    const { files, changes } = await prepareRefreshPlan(definitions, settings, dryRun);
    if (!dryRun && files.length) {
      await applyInstallPlan(files, settings, { verifyInstalledConfig: false, checkSnapshots: true });
    }
    return { dryRun, targets: targets.map((target) => target.id), changes };
  };
  if (dryRun) return await refresh();
  return await withInstallerTransactionLocks(settings, refresh);
}

function createInstallTarget(definition: TargetDefinition): InstallTarget {
  return {
    id: definition.id,
    label: definition.label,
    detect: (options = {}) => Promise.resolve(detectTarget(definition, options)),
    printConfig: (options = { targetId: definition.id }) => printTargetConfig(definition, options),
    install: async (options = {}) => await installTarget(definition, options),
    uninstall: async (options = {}) => await uninstallTarget(definition, options),
  };
}

async function resolveRequestedTargets(options: InstallOptions): Promise<InstallTarget[]> {
  if (options.targetIds?.length) {
    return options.targetIds.map((id) => createInstallTarget(definitionForTarget(id)));
  }
  const targets = listInstallTargets();
  const detections = await Promise.all(targets.map(async (target) => await target.detect(options)));
  const detectedTargets: InstallTarget[] = [];
  for (const [index, target] of targets.entries()) {
    const detection = detections[index];
    if (detection?.detected) detectedTargets.push(target);
  }
  return detectedTargets;
}

function assertWriteAllowed(options: InstallOptions): void {
  if (options.dryRun) return;
  if (options.yes) return;
  throw new Error("Writes require --yes. Use --dry-run to inspect changes first.");
}

function detectTarget(definition: TargetDefinition, options: InstallOptions): TargetDetection {
  const settings = installerSettings(options);
  const configPath = definition.configPath?.(settings);
  const skillTargetDir = getSkillTargetDirForAgent(definition.id, settings.homeDir, settings.env);
  if (configPath !== undefined && pathExists(path.dirname(configPath))) {
    return {
      detected: true,
      reason: `${definition.label} config directory exists`,
      configPath: normalizePathForDisplay(configPath),
      skillTargetDir: normalizePathForDisplay(skillTargetDir),
    };
  }
  if (pathExists(path.dirname(skillTargetDir))) {
    return {
      detected: true,
      reason: `${definition.label} skill directory exists`,
      ...(configPath !== undefined ? { configPath: normalizePathForDisplay(configPath) } : {}),
      skillTargetDir: normalizePathForDisplay(skillTargetDir),
    };
  }
  const baseSkillDirExists = definition.kind === "skill-only" && pathExists(path.dirname(path.dirname(skillTargetDir)));
  return {
    detected: baseSkillDirExists,
    reason: baseSkillDirExists ? `${definition.label} base directory exists` : `${definition.label} was not detected`,
    ...(configPath !== undefined ? { configPath: normalizePathForDisplay(configPath) } : {}),
    skillTargetDir: normalizePathForDisplay(skillTargetDir),
  };
}

async function installTarget(definition: TargetDefinition, options: InstallOptions): Promise<InstallResult> {
  assertWriteAllowed(options);
  return await installDefinitions([definition], options);
}

async function installDefinitions(
  definitions: readonly TargetDefinition[],
  options: InstallOptions,
): Promise<InstallResult> {
  const settings = installerSettings(options);
  const dryRun = options.dryRun ?? false;
  const force = options.force ?? false;
  const install = async (): Promise<InstallResult> => {
    const plan = await prepareInstallPlan(definitions, settings, dryRun, force);
    if (!dryRun) await applyInstallPlan(plan.files, settings);
    return {
      installed: plan.changes.some((change) => change.action === "create" || change.action === "update"),
      verified: !dryRun,
      dryRun,
      targets: definitions.map((definition) => definition.id),
      changes: [...plan.changes],
    };
  };
  if (dryRun) return await install();
  return await withInstallerTransactionLocks(settings, install);
}

async function prepareInstallPlan(
  definitions: readonly TargetDefinition[],
  settings: InstallerSettings,
  dryRun: boolean,
  force: boolean,
): Promise<InstallPlan> {
  const bundledSkill = await fsp.readFile(bundledSkillFilePath());
  const bundledSkillSha = skillContentSha256(bundledSkill);
  const files: PlannedInstallFile[] = [];
  const conflicts: InstallerCollision[] = [];
  for (const definition of definitions) {
    const skillTargetDir = getSkillTargetDirForAgent(definition.id, settings.homeDir, settings.env);
    const skillRoot = skillInstallRoot(definition, settings);
    const skillPath = path.join(skillTargetDir, "SKILL.md");
    const markerPath = path.join(skillTargetDir, INSTALL_MARKER_FILENAME);
    const skillSnapshot = await snapshotInstallFile(skillPath, skillRoot);
    const markerSnapshot = await snapshotInstallFile(markerPath, skillRoot);
    const skillCollision = findSkillCollision(
      definition,
      skillPath,
      skillSnapshot.bytes,
      markerSnapshot.bytes,
      bundledSkill,
    );
    if (skillCollision && !force) {
      conflicts.push(skillCollision);
      continue;
    }

    addPlannedInstallFile(
      files,
      createPlannedInstallFile(definition, "skill", skillPath, skillRoot, bundledSkill, skillSnapshot, dryRun),
    );

    let recordedConfig: RecordedConfig | null = null;
    let configFile: PlannedInstallFile | undefined;
    if (definition.configPath) {
      const configPath = definition.configPath(settings);
      const configRoot = configInstallRoot(definition, settings);
      const configSnapshot = await snapshotInstallFile(configPath, configRoot);
      const existing = configSnapshot.bytes?.toString("utf8") ?? null;
      const collision = findConfigCollision(definition, configPath, existing);
      if (collision) {
        conflicts.push(collision);
        continue;
      }
      const next = renderConfigWithCodegraph(definition, existing, configPath);
      recordedConfig = recordInstalledConfig(definition, configPath, existing, next, markerSnapshot.bytes);
      configFile = createPlannedInstallFile(
        definition,
        "config",
        configPath,
        configRoot,
        Buffer.from(next),
        configSnapshot,
        dryRun,
      );
    }
    const markerContent = Buffer.from(renderInstallMarker(definition, bundledSkillSha, recordedConfig));
    addPlannedInstallFile(
      files,
      createPlannedInstallFile(definition, "marker", markerPath, skillRoot, markerContent, markerSnapshot, dryRun),
    );
    if (configFile) addPlannedInstallFile(files, configFile);
  }
  if (conflicts.length) throw new InstallerCollisionError(conflicts);
  return {
    files,
    changes: files.map((file) => file.change),
  };
}

async function prepareRefreshPlan(
  definitions: readonly TargetDefinition[],
  settings: InstallerSettings,
  dryRun: boolean,
): Promise<{ files: PlannedInstallFile[]; changes: RefreshChange[] }> {
  const files: PlannedInstallFile[] = [];
  const changes: RefreshChange[] = [];
  if (!definitions.length) return { files, changes };
  const bundledSkill = await fsp.readFile(bundledSkillFilePath());
  const desiredSha = skillContentSha256(bundledSkill);
  for (const definition of definitions) {
    const skillTargetDir = getSkillTargetDirForAgent(definition.id, settings.homeDir, settings.env);
    const skillRoot = skillInstallRoot(definition, settings);
    const skillPath = path.join(skillTargetDir, "SKILL.md");
    const markerPath = path.join(skillTargetDir, INSTALL_MARKER_FILENAME);
    const configPath = definition.configPath?.(settings);
    const changeAt = (filePath: string) => ({ target: definition.id, path: normalizePathForDisplay(filePath), dryRun });
    const markerSnapshot = await refreshFileSnapshot(markerPath, skillRoot);
    if ("action" in markerSnapshot) {
      changes.push({ ...changeAt(markerPath), ...markerSnapshot });
      changes.push({ ...changeAt(skillPath), action: "not-installed" });
      if (configPath) changes.push({ ...changeAt(configPath), action: "not-installed" });
      continue;
    }
    const marker = readRefreshMarker(definition, markerSnapshot.bytes);
    if (!marker) {
      changes.push({ ...changeAt(skillPath), action: "not-installed" });
      if (configPath) changes.push({ ...changeAt(configPath), action: "not-installed" });
      if (markerSnapshot.bytes) {
        changes.push({
          ...changeAt(markerPath),
          action: "skipped",
          fields: ["ownership marker"],
          remedy: "Restore the original ownership marker, or manage this client configuration manually.",
        });
      }
      continue;
    }
    const skillSnapshot = await refreshFileSnapshot(skillPath, skillRoot);
    const skill =
      "action" in skillSnapshot ? skillSnapshot : planSkillRefresh(skillSnapshot.bytes, marker.skillSha, desiredSha);
    changes.push({ ...changeAt(skillPath), ...skill });
    if (skill.action === "update" && !("action" in skillSnapshot)) {
      addPlannedInstallFile(
        files,
        createPlannedInstallFile(definition, "skill", skillPath, skillRoot, bundledSkill, skillSnapshot, dryRun),
      );
    }

    let nextConfig = marker.config;
    let refreshedConfig = false;
    if (configPath) {
      const configRoot = configInstallRoot(definition, settings);
      const configSnapshot = await refreshFileSnapshot(configPath, configRoot);
      if ("action" in configSnapshot) {
        changes.push({ ...changeAt(configPath), ...configSnapshot });
      } else {
        const config = planConfigRefresh(definition, configPath, configSnapshot.bytes, marker);
        if (config.action === "update") {
          const file = createPlannedInstallFile(
            definition,
            "config",
            configPath,
            configRoot,
            Buffer.from(config.content),
            configSnapshot,
            dryRun,
          );
          addPlannedInstallFile(files, file);
          changes.push({ ...changeAt(configPath), action: config.action, diff: config.diff });
          nextConfig = { path: normalizePathForDisplay(configPath), form: config.form };
          refreshedConfig = true;
        } else if (config.action === "unchanged") {
          changes.push({ ...changeAt(configPath), action: config.action });
          nextConfig ??= { path: normalizePathForDisplay(configPath), form: config.form };
        } else {
          changes.push({ ...changeAt(configPath), ...config });
        }
      }
    }
    if (skill.action === "update" || refreshedConfig) {
      const skillSha = skill.action === "update" ? desiredSha : marker.skillSha;
      const content = Buffer.from(renderInstallMarker(definition, skillSha, nextConfig));
      addPlannedInstallFile(
        files,
        createPlannedInstallFile(definition, "marker", markerPath, skillRoot, content, markerSnapshot, dryRun),
      );
      const diff: OwnedFieldDiff[] = [];
      if (skill.action === "update") diff.push(...skill.diff);
      if (nextConfig && nextConfig.form !== marker.config?.form) {
        const before = marker.config?.form;
        diff.push({ field: "mcpConfig.form", ...(before ? { before } : {}), after: nextConfig.form });
      }
      changes.push({ ...changeAt(markerPath), action: "update", diff });
    } else {
      changes.push({ ...changeAt(markerPath), action: "unchanged" });
    }
  }
  return { files, changes };
}

async function refreshFileSnapshot(
  filePath: string,
  root: string,
): Promise<InstallFileSnapshot | Extract<RefreshOutcome, { action: "skipped" }>> {
  try {
    return await snapshotInstallFile(filePath, root);
  } catch {
    return {
      action: "skipped",
      fields: ["file"],
      remedy: "Use a readable regular file inside the configured client directory and retry.",
    };
  }
}

function planSkillRefresh(bytes: Buffer | null, before: string | undefined, after: string): RefreshOutcome {
  if (!bytes) return { action: "not-installed" };
  if (before && before === skillContentSha256(bytes)) {
    if (before === after) return { action: "unchanged" };
    return { action: "update", diff: [{ field: "skillSha256", before, after }] };
  }
  return {
    action: "skipped",
    fields: ["SKILL.md"],
    remedy: before
      ? "Merge the bundled skill manually, or restore the original installed skill and retry."
      : "This older marker lacks a skill checksum. Back up the skill and merge the bundled skill manually.",
  };
}

function planConfigRefresh(
  definition: TargetDefinition,
  configPath: string,
  bytes: Buffer | null,
  marker: InstallMarker,
): ConfigRefresh {
  if (!bytes || marker.config === null) return { action: "not-installed" };
  if (marker.config && !sameInstallPath(marker.config.path, configPath)) return { action: "not-installed" };
  const source = bytes.toString("utf8");
  try {
    if (definition.kind === "toml-block") {
      if (!inspectCodexTomlOwnership(source, configPath)) return { action: "not-installed" };
      const parsed = parseToml(source);
      const actual = readRecordProperty(parsed, "mcp_servers").codegraph;
      const fields = differingFields(actual, CODEX_CONFIG_FORM);
      if (fields.length) return skipEditedFields(fields);
      return { action: "unchanged", form: CODEX_CONFIG_FORM.id };
    }
    const current = jsonConfigForm(definition);
    const previous = legacyJsonForm(definition);
    const forms = previous ? [previous, current] : [current];
    let candidates = forms;
    if (marker.config) {
      const formId = marker.config.form;
      candidates = forms.filter((form) => form.id === formId);
      if (!candidates.length) {
        return {
          action: "skipped",
          fields: [current.entry.join(".")],
          remedy:
            "The recorded installer form is not recognized. Use the version that installed it or merge it manually.",
        };
      }
    } else if (definition.kind === "json-opencode-mcp" && previous) {
      // The old marker predates the nested OpenCode layout; it cannot own a nested entry.
      candidates = [previous];
    }
    return planJsonConfigRefresh(source, current, candidates, usesJsonc(definition));
  } catch (error) {
    return {
      action: "skipped",
      fields: ["MCP configuration"],
      // Parser errors can include values from unrelated settings.
      remedy:
        error instanceof Error && error.message.startsWith("Remove duplicate ")
          ? error.message
          : "Fix the client configuration before retrying; use --print-config to see the current snippet.",
    };
  }
}

function skillInstallRoot(definition: TargetDefinition, settings: InstallerSettings): string {
  if (definition.id === "opencode") return opencodeConfigHome(settings);
  if (definition.id === "codex") return settings.env.CODEX_HOME?.trim() || settings.homeDir;
  return settings.homeDir;
}

function configInstallRoot(definition: TargetDefinition, settings: InstallerSettings): string {
  if (definition.id === "opencode" || definition.id === "kilo") return opencodeConfigHome(settings);
  return settings.homeDir;
}

function createPlannedInstallFile(
  definition: TargetDefinition,
  role: InstallerFileRole,
  filePath: string,
  root: string,
  content: Buffer | null,
  snapshot: InstallFileSnapshot,
  dryRun: boolean,
): PlannedInstallFile {
  const unchanged = content === null ? snapshot.bytes === null : (snapshot.bytes?.equals(content) ?? false);
  let action: InstallChange["action"];
  if (unchanged) action = "unchanged";
  else if (content === null) action = "delete";
  else if (snapshot.bytes === null) action = "create";
  else action = "update";
  return {
    target: definition.id,
    role,
    path: filePath,
    root,
    content,
    snapshot,
    change: change(definition.id, action, filePath, dryRun),
  };
}

function addPlannedInstallFile(files: PlannedInstallFile[], file: PlannedInstallFile): void {
  const duplicate = files.find((existing) => sameInstallPath(existing.path, file.path));
  if (duplicate) {
    throw new Error(
      `Install targets resolve to the same destination ${normalizePathForDisplay(file.path)} (${duplicate.target} and ${file.target}).`,
    );
  }
  files.push(file);
}

function sameInstallPath(left: string, right: string): boolean {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

async function applyInstallPlan(
  files: readonly PlannedInstallFile[],
  settings: InstallerSettings,
  { verifyInstalledConfig = true, checkSnapshots = false } = {},
): Promise<void> {
  const applied: PlannedInstallFile[] = [];
  try {
    for (const file of files) {
      if (file.change.action === "unchanged") continue;
      if (file.content === null) {
        await removePlannedInstallFile(file.path, file.root);
      } else {
        await writeTextFileAtomic(file.path, file.content, {
          mode: file.snapshot.mode ?? 0o600,
          root: file.root,
          kernelPath: installerKernelLockPath(settings, `${file.path}.codegraph-lock`),
          ...(checkSnapshots ? { expected: file.snapshot } : {}),
        });
      }
      applied.push(file);
    }
    await verifyInstallPlan(files, verifyInstalledConfig);
  } catch (error) {
    const rollbackFailures = await rollbackInstallPlan(checkSnapshots ? applied : files, settings, checkSnapshots);
    if (rollbackFailures.length) {
      const details = rollbackFailures
        .map(
          ({ file, error: rollbackError }) =>
            `${normalizePathForDisplay(file.path)} (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)})`,
        )
        .join(", ");
      throw new Error(`Codegraph installer failed and rollback could not restore: ${details}`, { cause: error });
    }
    throw error;
  }
}

type InstallRollbackFailure = {
  file: PlannedInstallFile;
  error: unknown;
};

async function rollbackInstallPlan(
  files: readonly PlannedInstallFile[],
  settings: InstallerSettings,
  checkSnapshots: boolean,
): Promise<InstallRollbackFailure[]> {
  const failures: InstallRollbackFailure[] = [];
  for (const file of [...files].reverse()) {
    try {
      if (file.snapshot.bytes === null) {
        await removePlannedInstallFile(file.path, file.root);
        continue;
      }
      await writeTextFileAtomic(file.path, file.snapshot.bytes, {
        mode: file.snapshot.mode ?? 0o600,
        root: file.root,
        kernelPath: installerKernelLockPath(settings, `${file.path}.codegraph-lock`),
        ...(checkSnapshots ? { expected: { bytes: file.content, mode: file.snapshot.mode } } : {}),
      });
    } catch (error) {
      failures.push({ file, error });
    }
  }
  return failures;
}

async function removePlannedInstallFile(filePath: string, root: string): Promise<void> {
  await assertNoSymbolicLinksWithinRoot(filePath, root);
  await fsp.rm(filePath, { force: true });
}

async function verifyInstallPlan(files: readonly PlannedInstallFile[], verifyInstalledConfig: boolean): Promise<void> {
  for (const file of files) {
    const actual = await snapshotInstallFile(file.path, file.root);
    if (file.content === null) {
      if (actual.bytes !== null) {
        throw new Error(
          `Codegraph installer ${file.role} verification failed for ${normalizePathForDisplay(file.path)}.`,
        );
      }
      continue;
    }
    if (actual.bytes === null || !actual.bytes.equals(file.content)) {
      throw new Error(
        `Codegraph installer ${file.role} verification failed for ${normalizePathForDisplay(file.path)}.`,
      );
    }
    if (!verifyInstalledConfig || file.role !== "config") continue;
    const definition = definitionForTarget(file.target);
    if (!configContainsInstallerServer(definition, actual.bytes.toString("utf8"), file.path)) {
      throw new Error(`Codegraph installer config verification failed for ${normalizePathForDisplay(file.path)}.`);
    }
  }
}

async function uninstallTarget(definition: TargetDefinition, options: UninstallOptions): Promise<UninstallResult> {
  assertWriteAllowed(options);
  return await uninstallDefinitions([definition], options);
}

async function uninstallDefinitions(
  definitions: readonly TargetDefinition[],
  options: UninstallOptions,
): Promise<UninstallResult> {
  const settings = installerSettings(options);
  const dryRun = options.dryRun ?? false;
  const uninstall = async (): Promise<UninstallResult> => {
    const plan = await prepareUninstallPlan(definitions, settings, dryRun);
    if (!dryRun) await applyInstallPlan(plan.files, settings, { verifyInstalledConfig: false });
    return {
      uninstalled: plan.changes.some(
        (plannedChange) => plannedChange.action === "delete" || plannedChange.action === "update",
      ),
      dryRun,
      targets: definitions.map((definition) => definition.id),
      changes: [...plan.changes],
    };
  };
  if (dryRun) return await uninstall();
  return await withInstallerTransactionLocks(settings, uninstall);
}

async function prepareUninstallPlan(
  definitions: readonly TargetDefinition[],
  settings: InstallerSettings,
  dryRun: boolean,
): Promise<InstallPlan> {
  const files: PlannedInstallFile[] = [];
  for (const definition of definitions) {
    const skillTargetDir = getSkillTargetDirForAgent(definition.id, settings.homeDir, settings.env);
    const skillRoot = skillInstallRoot(definition, settings);
    const skillPath = path.join(skillTargetDir, "SKILL.md");
    const markerPath = path.join(skillTargetDir, INSTALL_MARKER_FILENAME);
    const skillSnapshot = await snapshotInstallFile(skillPath, skillRoot);
    const markerSnapshot = await snapshotInstallFile(markerPath, skillRoot);
    const removeOwnedSkill = isInstallerOwnedSkill(markerSnapshot.bytes, skillSnapshot.bytes);
    const removeOrphanMarker = skillSnapshot.bytes === null && markerSnapshot.bytes !== null;
    addPlannedInstallFile(
      files,
      createPlannedInstallFile(
        definition,
        "skill",
        skillPath,
        skillRoot,
        removeOwnedSkill ? null : skillSnapshot.bytes,
        skillSnapshot,
        dryRun,
      ),
    );
    addPlannedInstallFile(
      files,
      createPlannedInstallFile(
        definition,
        "marker",
        markerPath,
        skillRoot,
        removeOwnedSkill || removeOrphanMarker ? null : markerSnapshot.bytes,
        markerSnapshot,
        dryRun,
      ),
    );

    if (definition.kind === "skill-only") continue;
    const configPath = requireConfigPath(definition, settings);
    const configRoot = configInstallRoot(definition, settings);
    const configSnapshot = await snapshotInstallFile(configPath, configRoot);
    let configContent = configSnapshot.bytes;
    const recorded = readRefreshMarker(definition, markerSnapshot.bytes)?.config;
    const unownedConfig = recorded === null || (recorded && !sameInstallPath(recorded.path, configPath));
    if (configSnapshot.bytes !== null && !unownedConfig) {
      const existing = configSnapshot.bytes.toString("utf8");
      const next = removeCodegraphConfig(definition, existing, configPath, recorded?.form);
      if (next !== existing) configContent = next.trim() ? Buffer.from(next, "utf8") : null;
    }
    addPlannedInstallFile(
      files,
      createPlannedInstallFile(definition, "config", configPath, configRoot, configContent, configSnapshot, dryRun),
    );
  }
  return {
    files,
    changes: files.map((file) => file.change),
  };
}

function skillContentSha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function renderInstallMarker(
  definition: TargetDefinition,
  skillSha: string | undefined,
  config: RecordedConfig | null | undefined,
): string {
  const lines = [`Installed by codegraph install for ${definition.label}.`];
  if (skillSha) lines.push(`skillSha256=${skillSha}`);
  if (config !== undefined) lines.push(`mcpConfigV1=${JSON.stringify(config)}`);
  lines.push(refreshMarkerGuidance(definition));
  return `${lines.join("\n")}\n`;
}

function refreshMarkerGuidance(definition: TargetDefinition): string {
  return `Run codegraph install --refresh --target ${definition.id} to preview updates.`;
}

function readRefreshMarker(definition: TargetDefinition, bytes: Buffer | null): InstallMarker | undefined {
  if (!bytes) return undefined;
  const lines = bytes.toString("utf8").trimEnd().split(/\r?\n/u);
  if (lines.shift() !== `Installed by codegraph install for ${definition.label}.`) return undefined;
  const guidance = lines.pop();
  const oldGuidance = `Run codegraph install --target ${definition.id} --yes --force to refresh bundled skill files.`;
  const earliestGuidance = `Run codegraph skill install --agent ${definition.id} --force to refresh bundled skill files.`;
  if (guidance !== refreshMarkerGuidance(definition) && guidance !== oldGuidance && guidance !== earliestGuidance) {
    return undefined;
  }
  const hash = /^skillSha256=([a-f0-9]{64})$/u.exec(lines[0] ?? "")?.[1];
  if (hash) lines.shift();
  const marker: InstallMarker = hash ? { skillSha: hash } : {};
  if (!lines.length) return marker;
  if (lines.length !== 1 || !lines[0]?.startsWith("mcpConfigV1=")) return undefined;
  try {
    const record = lines[0].slice("mcpConfigV1=".length);
    const parsed = JSON.parse(record) as unknown;
    if (parsed === null) return { ...marker, config: null };
    if (isPlainRecord(parsed) && typeof parsed.path === "string" && typeof parsed.form === "string") {
      const config = { path: parsed.path, form: parsed.form };
      if (JSON.stringify(config) === record) return { ...marker, config };
    }
  } catch {
    // Invalid provenance is not ownership evidence.
  }
  return undefined;
}

function recordInstalledConfig(
  definition: TargetDefinition,
  configPath: string,
  existing: string | null,
  next: string,
  markerBytes: Buffer | null,
): RecordedConfig | null {
  const displayPath = normalizePathForDisplay(configPath);
  if (definition.kind === "toml-block") {
    return inspectCodexTomlOwnership(next, configPath) ? { path: displayPath, form: CODEX_CONFIG_FORM.id } : null;
  }
  const form = jsonConfigForm(definition);
  if (next !== existing) return { path: displayPath, form: form.id };
  const marker = readRefreshMarker(definition, markerBytes);
  if (!marker) return null;
  if (marker.config !== undefined) return marker.config;
  const parsed = parseTargetConfig(definition, existing, configPath);
  const previous = legacyJsonForm(definition);
  if (previous && jsonValueEquals(jsonServerAt(parsed, previous.entry), previous.fields)) {
    return { path: displayPath, form: previous.id };
  }
  if (definition.kind === "json-opencode-mcp") return null;
  if (jsonValueEquals(jsonServerAt(parsed, form.entry), form.fields)) return { path: displayPath, form: form.id };
  return null;
}

function isValidInstallMarker(markerBytes: Buffer): boolean {
  return markerBytes.toString("utf8").includes("Installed by codegraph install for ");
}

function readSkillShaFromMarker(markerBytes: Buffer): string | null {
  const match = /^skillSha256=([a-f0-9]{64})$/m.exec(markerBytes.toString("utf8"));
  return match?.[1] ?? null;
}

function isInstallerOwnedSkill(markerBytes: Buffer | null, skillBytes: Buffer | null): boolean {
  if (markerBytes === null || skillBytes === null) return false;
  if (!isValidInstallMarker(markerBytes)) return false;
  const recordedSha = readSkillShaFromMarker(markerBytes);
  if (recordedSha === null) return false;
  return recordedSha === skillContentSha256(skillBytes);
}

function findSkillCollision(
  definition: TargetDefinition,
  skillPath: string,
  skillBytes: Buffer | null,
  markerBytes: Buffer | null,
  bundledSkill: Buffer,
): InstallerCollision | undefined {
  if (skillBytes === null) return undefined;
  if (markerBytes === null && skillBytes.equals(bundledSkill)) return undefined;
  if (isInstallerOwnedSkill(markerBytes, skillBytes)) return undefined;
  return {
    target: definition.id,
    path: normalizePathForDisplay(skillPath),
    kind: "user-owned-skill",
  };
}

function findConfigCollision(
  definition: TargetDefinition,
  configPath: string,
  existing: string | null,
): InstallerCollision | undefined {
  if (definition.kind === "skill-only") return undefined;
  if (definition.kind === "toml-block") {
    inspectCodexTomlOwnership(existing ?? "", configPath);
    const hasUnmarkedTable = findCodegraphTomlTableIndexes(existing ?? "").length;
    if (!hasUnmarkedTable || isInstallCompatibleCodexTomlTable(existing ?? "")) return undefined;
    return {
      target: definition.id,
      path: normalizePathForDisplay(configPath),
      kind: "user-owned-codegraph-table",
    };
  }
  if (existing === null) return undefined;
  const parsed = parseTargetConfig(definition, existing, configPath);
  const entry = installJsonEntry(definition, parsed);
  if (!entry.ambiguous && (entry.value === undefined || isInstallCompatibleJsonServer(definition, entry))) {
    return undefined;
  }
  return {
    target: definition.id,
    path: normalizePathForDisplay(configPath),
    kind: "user-owned-codegraph-entry",
  };
}

function configContainsInstallerServer(definition: TargetDefinition, config: string, configPath: string): boolean {
  if (definition.kind === "toml-block") {
    return hasExactlyOneCompleteCodexTomlBlock(config, configPath) || isInstallCompatibleCodexTomlTable(config);
  }
  if (definition.kind === "skill-only") return true;
  const parsed = parseTargetConfig(definition, config, configPath);
  const entry = installJsonEntry(definition, parsed);
  return !entry.ambiguous && isInstallCompatibleJsonServer(definition, entry);
}

function renderConfigWithCodegraph(definition: TargetDefinition, existing: string | null, configPath: string): string {
  if (definition.kind === "toml-block") {
    if (existing !== null && isInstallCompatibleCodexTomlTable(existing)) return existing;
    return upsertMarkedTomlBlock(existing ?? "", codexTomlSnippet(), configPath);
  }
  const parsed = parseTargetConfig(definition, existing, configPath);
  const configured = installJsonEntry(definition, parsed);
  if (
    isInstallCompatibleJsonServer(definition, configured) &&
    !isLegacyCursorJsonServer(definition, configured.value)
  ) {
    return existing ?? renderJsonConfig(parsed);
  }
  const entry = jsonConfigForm(definition).entry;
  if (usesJsonc(definition)) return modifyJsoncConfig(existing, entry, codegraphJsonServer(definition));
  const [property] = entry;
  const servers = readRecordProperty(parsed, property!);
  servers.codegraph = codegraphJsonServer(definition);
  parsed[property!] = servers;
  return renderJsonConfig(parsed);
}

function removeCodegraphConfig(
  definition: TargetDefinition,
  existing: string,
  configPath: string,
  recordedForm: string | undefined,
): string {
  if (definition.kind === "toml-block") {
    return removeMarkedTomlBlock(existing, configPath);
  }
  const parsed = parseTargetConfig(definition, existing, configPath);
  const entry = installJsonEntry(definition, parsed);
  if (entry.ambiguous || !isInstallerOwnedJsonServer(definition, entry, recordedForm)) return existing;
  if (definition.kind === "json-opencode-mcp") {
    if (existing === modifyJsoncConfig(null, entry.path, entry.value)) return "";
    return modifyJsoncConfig(existing, entry.path, undefined);
  }
  const property = entry.path[0]!;
  const servers = readRecordProperty(parsed, property);
  if (usesJsonc(definition)) {
    const targetPath = Object.keys(servers).length === 1 ? [property] : entry.path;
    return modifyJsoncConfig(existing, targetPath, undefined);
  }
  delete servers.codegraph;
  if (Object.keys(servers).length) {
    parsed[property] = servers;
  } else {
    delete parsed[property];
  }
  return renderJsonConfig(parsed);
}

function printTargetConfig(definition: TargetDefinition, _options: PrintConfigOptions): string {
  if (definition.kind === "toml-block") return codexTomlSnippet();
  if (definition.kind === "skill-only") {
    return `codegraph skill install --agent ${definition.id}\n`;
  }
  const form = jsonConfigForm(definition);
  return renderJsonConfig(form.entry.reduceRight<JsonRecord>((value, key) => ({ [key]: value }), form.fields));
}

const MCP_SERVERS_ENTRY = ["mcpServers", "codegraph"] as const;
const KILO_ENTRY = ["mcp", "codegraph"] as const;

function jsonConfigForm(definition: TargetDefinition, legacy = false): ConfigForm {
  let entry: readonly string[] = MCP_SERVERS_ENTRY;
  let id = `${definition.id}-stdio-v1`;
  if (definition.kind === "json-opencode-mcp") {
    entry = legacy ? OPENCODE_LEGACY_ENTRY : OPENCODE_ENTRY;
    id = legacy ? "opencode-local-v1" : "opencode-local-v2";
  } else if (definition.kind === "json-kilo-mcp") {
    entry = KILO_ENTRY;
  } else if (definition.id === "cursor" && !legacy) {
    id = "cursor-stdio-v2";
  }
  return { id, entry, fields: codegraphJsonServer(definition, legacy) };
}

function legacyJsonForm(definition: TargetDefinition): ConfigForm | undefined {
  if (definition.kind === "json-opencode-mcp" || definition.id === "cursor") return jsonConfigForm(definition, true);
  return undefined;
}

function jsonServerAt(config: JsonRecord, entry: readonly string[]): unknown {
  let parent = config;
  for (const key of entry.slice(0, -1)) parent = readRecordProperty(parent, key);
  return parent[entry.at(-1)!];
}

type JsonInstallEntry = { path: readonly string[]; value: unknown; ambiguous: boolean };

function installJsonEntry(definition: TargetDefinition, parsed: JsonRecord): JsonInstallEntry {
  const path = jsonConfigForm(definition).entry;
  const value = jsonServerAt(parsed, path);
  if (definition.kind !== "json-opencode-mcp") return { path, value, ambiguous: false };
  const oldValue = jsonServerAt(parsed, OPENCODE_LEGACY_ENTRY);
  if (oldValue === undefined) {
    const servers = readRecordProperty(readRecordProperty(parsed, "mcp"), "servers");
    return { path, value, ambiguous: Object.values(servers).some((server) => !isPlainRecord(server)) };
  }
  return { path: OPENCODE_LEGACY_ENTRY, value: oldValue, ambiguous: value !== undefined };
}

const CODEX_CONFIG_FORM: ConfigForm = {
  id: "codex-stdio-v1",
  entry: ["mcp_servers", "codegraph"],
  fields: {
    command: "codegraph",
    args: ["mcp", "serve", "--root", ".", "--stdio"],
    startup_timeout_ms: 20_000,
  },
};

function codexTomlSnippet(): string {
  const fields = Object.entries(CODEX_CONFIG_FORM.fields).map(([key, value]) => {
    const literal = Array.isArray(value)
      ? `[${value.map((item) => JSON.stringify(item)).join(", ")}]`
      : JSON.stringify(value);
    return `${key} = ${literal}`;
  });
  return `[${CODEX_CONFIG_FORM.entry.join(".")}]\n${fields.join("\n")}\n`;
}

function upsertMarkedTomlBlock(existing: string, snippet: string, configPath: string): string {
  const ownership = inspectCodexTomlOwnership(existing, configPath);
  const block = `${CODEGRAPH_TOML_MARKER_BEGIN}\n${snippet.trimEnd()}\n${CODEGRAPH_TOML_MARKER_END}`;
  const withoutBlock = (ownership === null ? existing : removeMarkedTomlBlock(existing, configPath)).trimEnd();
  const updated = withoutBlock ? `${withoutBlock}\n\n${block}\n` : `${block}\n`;
  inspectCodexTomlOwnership(updated, configPath);
  return updated;
}

function removeMarkedTomlBlock(existing: string, configPath: string): string {
  if (inspectCodexTomlOwnership(existing, configPath) === null) return existing;
  const begin = escapeRegExp(CODEGRAPH_TOML_MARKER_BEGIN);
  const end = escapeRegExp(CODEGRAPH_TOML_MARKER_END);
  const pattern = new RegExp(`\\n?${begin}[\\s\\S]*?${end}\\n?`, "g");
  return existing.replace(pattern, "\n").replace(/\n{3,}/g, "\n\n");
}

function hasExactlyOneCompleteCodexTomlBlock(config: string, configPath: string): boolean {
  try {
    return inspectCodexTomlOwnership(config, configPath) !== null;
  } catch {
    return false;
  }
}

function inspectCodexTomlOwnership(existing: string, configPath: string): CodexTomlBlock | null {
  const beginIndexes = findTokenIndexes(existing, CODEGRAPH_TOML_MARKER_BEGIN);
  const endIndexes = findTokenIndexes(existing, CODEGRAPH_TOML_MARKER_END);
  const tableIndexes = findCodegraphTomlTableIndexes(existing);
  if (!beginIndexes.length && !endIndexes.length) return null;
  if (
    beginIndexes.length !== 1 ||
    endIndexes.length !== 1 ||
    beginIndexes[0] === undefined ||
    endIndexes[0] === undefined
  ) {
    throw new Error(
      `Codex config contains an incomplete or malformed Codegraph installer marker block at ${normalizePathForDisplay(configPath)}.`,
    );
  }
  const beginIndex = beginIndexes[0];
  const endIndex = endIndexes[0];
  const hasSingleOwnedTable =
    tableIndexes.length === 1 &&
    tableIndexes[0] !== undefined &&
    tableIndexes[0] > beginIndex &&
    tableIndexes[0] < endIndex;
  if (beginIndex >= endIndex || !hasSingleOwnedTable) {
    throw new Error(
      `Codex config contains an incomplete or malformed Codegraph installer marker block at ${normalizePathForDisplay(configPath)}.`,
    );
  }
  return { beginIndex, endIndex };
}

function findTokenIndexes(content: string, token: string): number[] {
  const indexes: number[] = [];
  for (let index = content.indexOf(token); index !== -1; index = content.indexOf(token, index + token.length)) {
    indexes.push(index);
  }
  return indexes;
}

function findCodegraphTomlTableIndexes(content: string): number[] {
  const indexes: number[] = [];
  const tablePattern = /^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/gim;
  for (const match of content.matchAll(tablePattern)) {
    if (match.index === undefined) continue;
    const keyPath = parseTomlTableKey(match[1] ?? "");
    if (keyPath?.length === 2 && keyPath[0] === "mcp_servers" && keyPath[1] === "codegraph") {
      indexes.push(match.index);
    }
  }
  return indexes;
}

function parseTomlTableKey(raw: string): string[] | null {
  const segments: string[] = [];
  let index = 0;
  while (index < raw.length) {
    while (/\s/u.test(raw[index] ?? "")) index += 1;
    if (index >= raw.length) return segments;
    const quote = raw[index];
    if (quote === "'" || quote === '"') {
      const start = index;
      index += 1;
      let escaped = false;
      while (index < raw.length) {
        const character = raw[index];
        if (quote === '"' && character === "\\" && !escaped) {
          escaped = true;
          index += 1;
          continue;
        }
        if (character === quote && !escaped) break;
        escaped = false;
        index += 1;
      }
      if (raw[index] !== quote) return null;
      const encoded = raw.slice(start, index + 1);
      try {
        segments.push(quote === '"' ? JSON.parse(encoded) : encoded.slice(1, -1));
      } catch {
        return null;
      }
      index += 1;
    } else {
      const start = index;
      while (index < raw.length && !/[\s.]/u.test(raw[index] ?? "")) index += 1;
      const bare = raw.slice(start, index);
      if (!/^[A-Za-z0-9_-]+$/u.test(bare)) return null;
      segments.push(bare);
    }
    while (/\s/u.test(raw[index] ?? "")) index += 1;
    if (index >= raw.length) return segments;
    if (raw[index] !== ".") return null;
    index += 1;
  }
  return segments;
}

function isInstallCompatibleCodexTomlTable(config: string): boolean {
  if (findCodegraphTomlTableIndexes(config).length !== 1) return false;
  try {
    const parsed = parseToml(config);
    if (!isPlainRecord(parsed)) return false;
    const mcpServers = readRecordProperty(parsed, "mcp_servers");
    if (mcpServers === undefined) return false;
    const codegraph = readRecordProperty(mcpServers, "codegraph");
    if (codegraph === undefined) return false;
    return jsonValueEquals(codegraph, CODEX_CONFIG_FORM.fields);
  } catch {
    return false;
  }
}

function parseTargetConfig(definition: TargetDefinition, existing: string | null, configPath: string): JsonRecord {
  if (usesJsonc(definition)) return parseConfigJsonc(existing, configPath);
  return parseConfigJson(existing, configPath);
}

function usesJsonc(definition: TargetDefinition): boolean {
  return definition.kind === "json-opencode-mcp" || definition.kind === "json-kilo-mcp";
}

function parseConfigJsonc(existing: string | null, configPath: string): JsonRecord {
  if (existing === null || !existing.trim()) return {};
  const errors: ParseError[] = [];
  const parsed = parseJsonc(existing, errors, { allowTrailingComma: true }) as unknown;
  if (errors.length) {
    throw new Error(
      `Unable to parse ${normalizePathForDisplay(configPath)} as JSONC. Fix the file before running the installer.`,
    );
  }
  if (isPlainRecord(parsed)) return parsed;
  throw new Error(`${normalizePathForDisplay(configPath)} must contain a JSON object.`);
}

function modifyJsoncConfig(existing: string | null, targetPath: readonly string[], value: unknown): string {
  const source = existing?.trim() ? existing : "{}";
  const formattingOptions = jsoncFormattingOptions(source);
  const edits = modify(source, [...targetPath], value, { formattingOptions });
  const updated = applyEdits(source, edits);
  return updated.endsWith(formattingOptions.eol) ? updated : `${updated}${formattingOptions.eol}`;
}

function parseConfigJson(existing: string | null, configPath: string): JsonRecord {
  if (existing === null || !existing.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(existing);
    if (isPlainRecord(parsed)) return parsed;
  } catch (error) {
    throw new Error(
      `Unable to parse ${normalizePathForDisplay(configPath)} as JSON. Fix the file before running the installer.`,
      {
        cause: error,
      },
    );
  }
  throw new Error(`${normalizePathForDisplay(configPath)} must contain a JSON object.`);
}

function readRecordProperty(record: JsonRecord, property: string): JsonRecord {
  const value = record[property];
  if (value === undefined) return {};
  if (isPlainRecord(value)) return value;
  throw new Error(`Existing ${property} config must be a JSON object before codegraph can update it.`);
}

function renderJsonConfig(record: JsonRecord): string {
  if (!Object.keys(record).length) return "";
  return `${JSON.stringify(record, null, 2)}\n`;
}

// Cursor expands ${workspaceFolder} per workspace; a global "." would depend on the process cwd.
function codegraphJsonServer(definition: TargetDefinition, legacy = false): Record<string, ConfigValue> {
  const root = definition.id === "cursor" && !legacy ? "${workspaceFolder}" : ".";
  if (definition.kind === "json-opencode-mcp") {
    const command = ["codegraph", "mcp", "serve", "--root", root, "--stdio"];
    if (legacy) return { type: "local", enabled: true, command };
    return { type: "local", command, disabled: false, codemode: false };
  }
  if (definition.kind === "json-kilo-mcp") {
    return {
      type: "local",
      command: ["codegraph", "mcp", "serve", "--root", root, "--stdio"],
    };
  }
  if (definition.kind === "json-mcp-servers-no-type") {
    return {
      command: "codegraph",
      args: ["mcp", "serve", "--root", root, "--stdio"],
    };
  }
  return {
    type: "stdio",
    command: "codegraph",
    args: ["mcp", "serve", "--root", root, "--stdio"],
  };
}

function isInstallCompatibleJsonServer(definition: TargetDefinition, entry: JsonInstallEntry): boolean {
  if (isInstallerOwnedJsonServer(definition, entry)) return true;
  const { value } = entry;
  const usesMcpServers = definition.kind === "json-mcp-servers" || definition.kind === "json-mcp-servers-no-type";
  if (!usesMcpServers || !isPlainRecord(value)) return false;
  const withoutType = {
    command: "codegraph",
    args: ["mcp", "serve", "--root", ".", "--stdio"],
  };
  const withType = { type: "stdio", ...withoutType };
  return jsonValueEquals(value, withoutType) || jsonValueEquals(value, withType);
}

function isInstallerOwnedJsonServer(
  definition: TargetDefinition,
  entry: JsonInstallEntry,
  recordedForm?: string,
): boolean {
  const current = jsonConfigForm(definition);
  if ((!recordedForm || recordedForm === current.id) && entry.path === current.entry) {
    if (jsonValueEquals(entry.value, current.fields)) return true;
  }
  const previous = legacyJsonForm(definition);
  if (!previous || (recordedForm && recordedForm !== previous.id)) return false;
  return entry.path === previous.entry && jsonValueEquals(entry.value, previous.fields);
}

// Cursor configs written before `${workspaceFolder}` used `--root .`; the installer still owns them.
function isLegacyCursorJsonServer(definition: TargetDefinition, value: unknown): boolean {
  return definition.id === "cursor" && jsonValueEquals(value, codegraphJsonServer(definition, true));
}

function jsonValueEquals(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    return left.every((value, index) => jsonValueEquals(value, right[index]));
  }
  if (isPlainRecord(left) || isPlainRecord(right)) {
    if (!isPlainRecord(left) || !isPlainRecord(right)) return false;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of rightKeys) {
      if (!Object.prototype.hasOwnProperty.call(left, key)) return false;
      if (!jsonValueEquals(left[key], right[key])) return false;
    }
    return true;
  }
  return left === right;
}

function installerSettings(options: { homeDir?: string; env?: Record<string, string | undefined> }): InstallerSettings {
  let env = options.env;
  if (env === undefined) env = options.homeDir === undefined ? process.env : {};
  return {
    homeDir: options.homeDir ?? os.homedir(),
    env,
  };
}

function requireConfigPath(definition: TargetDefinition, settings: InstallerSettings): string {
  const configPath = definition.configPath?.(settings);
  if (configPath === undefined) {
    throw new Error(`${definition.label} does not have an MCP config file target.`);
  }
  return configPath;
}

function bundledSkillFilePath(): string {
  return path.join(getCodegraphPackageRoot(), "codegraph-skill", "codegraph", "SKILL.md");
}

async function snapshotInstallFile(filePath: string, root: string): Promise<InstallFileSnapshot> {
  await assertNoSymbolicLinksWithinRoot(filePath, root);
  try {
    const stats = await fsp.lstat(filePath);
    if (stats.isSymbolicLink()) throw unsafeSymbolicLinkError(filePath);
    if (!stats.isFile()) {
      throw new Error(`Expected a regular file at ${normalizePathForDisplay(filePath)} before running the installer.`);
    }
    return {
      bytes: await fsp.readFile(filePath),
      mode: stats.mode & 0o7777,
    };
  } catch (error) {
    if (isFileSystemErrorCode(error, "ENOENT")) {
      await confirmMissingPathHasDirectoryAncestors(filePath);
      return { bytes: null, mode: null };
    }
    throw error;
  }
}

async function assertNoSymbolicLinksWithinRoot(filePath: string, root: string): Promise<void> {
  const resolvedFilePath = path.resolve(filePath);
  const resolvedRoot = path.resolve(root);
  const relativePath = path.relative(resolvedRoot, resolvedFilePath);
  if (relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    throw new Error(
      `Installer destination ${normalizePathForDisplay(filePath)} escapes its configured root ${normalizePathForDisplay(root)}.`,
    );
  }
  for (let current = resolvedFilePath; current !== resolvedRoot; current = path.dirname(current)) {
    try {
      const stats = await fsp.lstat(current);
      if (stats.isSymbolicLink()) throw unsafeSymbolicLinkError(current);
    } catch (error) {
      if (!isFileSystemErrorCode(error, "ENOENT")) throw error;
    }
    if (path.dirname(current) === current) break;
  }
}

async function confirmMissingPathHasDirectoryAncestors(filePath: string): Promise<false> {
  let current = path.dirname(filePath);
  while (true) {
    try {
      const stats = await fsp.lstat(current);
      if (stats.isSymbolicLink()) throw unsafeSymbolicLinkError(current);
      if (!stats.isDirectory()) {
        throw Object.assign(new Error(`ENOTDIR: not a directory, stat '${filePath}'`), { code: "ENOTDIR" });
      }
      return false;
    } catch (error) {
      if (!isFileSystemErrorCode(error, "ENOENT")) throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function definitionForTarget(id: InstallTargetId): TargetDefinition {
  const definition = TARGET_DEFINITIONS.find((target) => target.id === id);
  if (!definition) throw new Error(`Unknown install target "${id}".`);
  return definition;
}

function isInstallTargetId(value: string): value is InstallTargetId {
  return DEFAULT_TARGET_IDS.includes(value as InstallTargetId);
}

function change(
  target: InstallTargetId,
  action: InstallChange["action"],
  filePath: string,
  dryRun: boolean,
): InstallChange {
  return {
    target,
    action,
    path: normalizePathForDisplay(filePath),
    dryRun,
  };
}

async function writeTextFileAtomic(
  filePath: string,
  content: string | Uint8Array,
  options: { mode?: number; root?: string; kernelPath?: string; expected?: InstallFileSnapshot } = {},
): Promise<void> {
  if (options.root === undefined) await assertNoSymbolicLinkAtPath(filePath);
  else await assertNoSymbolicLinksWithinRoot(filePath, options.root);
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await withInstallerLeaseLock(
    `${filePath}.codegraph-lock`,
    normalizePathForDisplay(filePath),
    async () => {
      if (options.root === undefined) await assertNoSymbolicLinkAtPath(filePath);
      else await assertNoSymbolicLinksWithinRoot(filePath, options.root);
      const nonce = `${process.pid}-${randomUUID()}`;
      const temporaryPath = `${filePath}.codegraph-tmp-${nonce}`;
      try {
        let mode = options.mode ?? 0o600;
        if (options.mode === undefined) {
          try {
            const existing = await fsp.lstat(filePath);
            if (existing.isSymbolicLink()) throw unsafeSymbolicLinkError(filePath);
            mode = existing.mode & 0o7777;
          } catch (error) {
            if (!isFileSystemErrorCode(error, "ENOENT")) throw error;
          }
        }
        await fsp.writeFile(temporaryPath, content, { encoding: "utf8", flag: "wx", mode });
        await fsp.chmod(temporaryPath, mode);
        if (options.expected && options.root) {
          const actual = await snapshotInstallFile(filePath, options.root);
          const expected = options.expected;
          const sameBytes = expected.bytes ? actual.bytes?.equals(expected.bytes) : actual.bytes === null;
          if (!sameBytes || actual.mode !== expected.mode) {
            throw new Error(
              `Config changed during refresh at ${normalizePathForDisplay(filePath)}. Preview the refresh again.`,
            );
          }
        }
        await renameTemporaryFile(temporaryPath, filePath);
      } catch (error) {
        if (isFileSystemErrorCode(error, "EACCES") || isFileSystemErrorCode(error, "EPERM")) {
          throw new Error(
            `Permission denied while updating user-owned path ${normalizePathForDisplay(filePath)}. Check its ownership and permissions, then retry without administrator mode.`,
            { cause: error },
          );
        }
        throw error;
      } finally {
        await fsp.rm(temporaryPath, { force: true }).catch(() => undefined);
      }
    },
    options.kernelPath ? { kernelPath: options.kernelPath } : undefined,
  );
}

async function assertNoSymbolicLinkAtPath(filePath: string): Promise<void> {
  try {
    const stats = await fsp.lstat(filePath);
    if (stats.isSymbolicLink()) throw unsafeSymbolicLinkError(filePath);
  } catch (error) {
    if (isFileSystemErrorCode(error, "ENOENT")) return;
    throw error;
  }
}

function unsafeSymbolicLinkError(filePath: string): Error {
  return new Error(
    `Refusing to replace symbolic link at ${normalizePathForDisplay(filePath)}. Use a regular file or directory instead.`,
  );
}

async function renameTemporaryFile(temporaryPath: string, filePath: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fsp.rename(temporaryPath, filePath);
      return;
    } catch (error) {
      if (!isFileSystemErrorCode(error, "EPERM") || attempt === 4) throw error;
      await waitForInstallerLockRetry();
    }
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
