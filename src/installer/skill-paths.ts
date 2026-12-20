import os from "node:os";
import path from "node:path";
import { pathExists } from "../util/package-info.js";

const SKILL_INSTALL_AGENTS = ["codex", "claude", "cursor", "gemini", "opencode", "omp", "kilo", "agents"] as const;
export type SkillInstallAgent = (typeof SKILL_INSTALL_AGENTS)[number];

export function getSkillTargetDirForAgent(
  agent: SkillInstallAgent,
  homeDir = os.homedir(),
  env: Record<string, string | undefined> = process.env,
): string {
  if (agent === "agents") {
    return path.join(homeDir, ".agents", "skills", "codegraph");
  }
  if (agent === "claude") {
    return path.join(homeDir, ".claude", "skills", "codegraph");
  }
  if (agent === "cursor") {
    return path.join(homeDir, ".cursor", "skills", "codegraph");
  }
  if (agent === "gemini") {
    return path.join(homeDir, ".gemini", "skills", "codegraph");
  }
  if (agent === "opencode") {
    const configHome = env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, ".config");
    return path.join(configHome, "opencode", "skills", "codegraph");
  }
  if (agent === "omp") {
    return path.join(homeDir, ".omp", "agent", "managed-skills", "codegraph");
  }
  if (agent === "kilo") {
    return path.join(homeDir, ".kilocode", "skills", "codegraph");
  }
  const codexHome = env.CODEX_HOME?.trim();
  if (codexHome) {
    return path.join(codexHome, "skills", "codegraph");
  }
  return path.join(homeDir, ".codex", "skills", "codegraph");
}

export const INSTALL_MARKER_FILENAME = "CODEGRAPH_INSTALLED";

export function hasInstalledClientMarker(): boolean {
  const homeDir = os.homedir();
  return SKILL_INSTALL_AGENTS.some((agent) =>
    pathExists(path.join(getSkillTargetDirForAgent(agent, homeDir), INSTALL_MARKER_FILENAME)),
  );
}
