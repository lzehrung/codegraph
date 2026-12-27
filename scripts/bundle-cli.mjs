import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createUnscopedMcpProtocolServer } from "../dist/mcp/unscoped.js";
import { getCodegraphVersion } from "../dist/util/package-info.js";
import { bundleCli, verifyBundledCli } from "./bundle-cli-lib.mjs";
import { writeDistReceipt } from "./conform/engine-evidence.mjs";
import { connectorWire, nativeTargetMetadata } from "./native-targets-lib.mjs";

const skipVerify = process.argv.includes("--skip-verify");

const bundle = await bundleCli();
// Capture the SDK's real envelopes and catalog, including the negotiated modern metadata.
async function opening(method, params) {
  const input = new PassThrough();
  const output = new PassThrough();
  const info = { name: "codegraph", version: getCodegraphVersion() };
  const handle = serveStdio(() => createUnscopedMcpProtocolServer(info, ""), {
    transport: new StdioServerTransport(input, output),
    legacy: "serve",
  });
  const ask = async (id, method, params) => {
    const reply = once(output, "data");
    input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const { result, error } = JSON.parse((await reply)[0].toString());
    if (error) throw new Error(error.message);
    return result;
  };
  const hello = await ask(1, method, params);
  const list = await ask(2, "tools/list", params._meta ? params : {});
  await handle.close();
  return { hello, list };
}
const startup = {
  connectorWire,
  connectorTargets: nativeTargetMetadata.filter(({ connector }) => connector).map(({ suffix }) => suffix),
  versions: SUPPORTED_PROTOCOL_VERSIONS,
  legacy: await opening("initialize", {
    protocolVersion: SUPPORTED_PROTOCOL_VERSIONS[0],
    capabilities: {},
    clientInfo: { name: "codegraph", version: "1" },
  }),
  modern: await opening("server/discover", {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  }),
};
await writeFile(new URL("../dist/mcp/stdio-startup.json", import.meta.url), JSON.stringify(startup));
console.log(`[codegraph] Bundled CLI entry ${bundle.bundledEntry} (${bundle.outputFiles.length} outputs).`);

if (!skipVerify) {
  const verified = await verifyBundledCli({ rootDir: bundle.rootDir });
  console.log(`[codegraph] Bundled CLI smoke ok (version ${verified.version}).`);
}
// Only the build pipeline that just ran tsc may attest the unbundled outputs.
if (process.argv.includes("--record-checkout-build")) writeDistReceipt(bundle.rootDir);
