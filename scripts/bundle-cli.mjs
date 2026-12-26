import { bundleCli, verifyBundledCli } from "./bundle-cli-lib.mjs";
import { writeDistReceipt } from "./conform/engine-evidence.mjs";

const skipVerify = process.argv.includes("--skip-verify");

const bundle = await bundleCli();
console.log(`[codegraph] Bundled CLI entry ${bundle.bundledEntry} (${bundle.outputFiles.length} outputs).`);

if (!skipVerify) {
  const verified = await verifyBundledCli({ rootDir: bundle.rootDir });
  console.log(`[codegraph] Bundled CLI smoke ok (version ${verified.version}).`);
}
// Only the build pipeline that just ran tsc may attest the unbundled outputs.
if (process.argv.includes("--record-checkout-build")) writeDistReceipt(bundle.rootDir);
