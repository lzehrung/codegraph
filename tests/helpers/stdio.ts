import { StdioClientTransport, type StdioServerParameters } from "@modelcontextprotocol/client/stdio";

const USER_FOLDERS = ["LOCALAPPDATA", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const;

/**
 * A stdio client whose server uses the user folders of this run (`tests/setup/temp-root.ts`). The transport hands on
 * only a few variables, on Linux none of these, and `codegraph server stop` would look for the server elsewhere.
 */
export function createStdioTransport(server: StdioServerParameters): StdioClientTransport {
  const folders = USER_FOLDERS.flatMap((name) => {
    const folder = process.env[name];
    return folder ? [[name, folder] as const] : [];
  });
  return new StdioClientTransport({ ...server, env: { ...Object.fromEntries(folders), ...server.env } });
}
