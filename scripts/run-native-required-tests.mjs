import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspectDistForTests } from "./ensure-dist-for-tests-lib.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const nativeRequiredEnv = { CODEGRAPH_NATIVE_REQUIRED: "1" };
export const nativeRequiredSuites = [
  "tests/native-parse-tree.test.ts",
  "tests/native-semantic-parity.test.ts",
  "tests/native-parser-ownership.test.ts",
  "tests/native-query-ownership-parity.test.ts",
  "tests/native-query-scope.test.ts",
  "tests/native-worker-parity.test.ts",
  "tests/detailed-symbol-native-only.test.ts",
  "tests/native-cache-windows.test.ts",
  "tests/call-hierarchy-language-parity.test.ts",
  "tests/type-hierarchy-language-parity.test.ts",
  "tests/native-combined-extraction.test.ts",
  "tests/native-file-lock.test.ts",
  "tests/native-query-sets.test.ts",
  "tests/cache-path-confinement.test.ts",
  "tests/duplicates.test.ts",
];

function run(command, args, extraEnv) {
  const result = spawnSync(command, args, {
    cwd: rootDir,
    shell: process.platform === "win32",
    stdio: "inherit",
    ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
    windowsHide: true,
  });
  if (result.error) {
    throw result.error;
  }
  return result.status ?? 1;
}

export async function requireNativeForTests() {
  const availability = await import("../dist/native/tree-sitter-native.js");
  if (availability.isNativeTreeSitterAvailable()) return;
  const loadError = availability.getNativeTreeSitterLoadError();
  const detail = loadError ? `\nNative load error: ${loadError.message}` : "";
  throw new Error(`Native-required tests need @lzehrung/codegraph-native to load successfully.${detail}`);
}

async function runNativeRequiredTests() {
  if (inspectDistForTests(rootDir).needsBuild) {
    const buildStatus = run("npm", ["run", "build"]);
    if (buildStatus) return buildStatus;
  }
  await requireNativeForTests();

  console.error(`[codegraph] Running ${nativeRequiredSuites.length} native-required JS test suites.`);
  return run("npx", ["vitest", "run", ...nativeRequiredSuites], nativeRequiredEnv);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await runNativeRequiredTests();
}
