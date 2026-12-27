import { rmSync } from "node:fs";
import { runBuildNativeIfAvailable } from "./build-native-if-available-lib.mjs";

// Never launch a stale workspace program if the native build is skipped.
const connector = process.platform === "win32" ? "codegraph-connector.exe" : "codegraph-connector";
rmSync(`packages/codegraph-native/${connector}`, { force: true });
process.exit(
  runBuildNativeIfAvailable({
    strict: process.argv.includes("--strict"),
  }),
);
