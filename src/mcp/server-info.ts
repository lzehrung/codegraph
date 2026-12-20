import type { Implementation } from "@modelcontextprotocol/server";
import { readCachedUpdateNotice } from "../update-notice.js";
import { formatUpdateNotice } from "../util/package-info.js";

export function readMcpServerInfo(name: string, version: string, packageRoot: string): Implementation {
  const notice = readCachedUpdateNotice({ version, packageRoot });
  return { name, version, ...(notice ? { description: formatUpdateNotice(notice) } : {}) };
}
