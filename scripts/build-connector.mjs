import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { currentNativeTargetSuffix } from "./certification/package-smoke-lib.mjs";
import { getNativeTargetMetadata, stageConnector } from "./native-targets-lib.mjs";

const release = process.argv[2];
const suffix = release ?? currentNativeTargetSuffix();
if (suffix) {
  const { connector } = getNativeTargetMetadata(suffix);
  if (connector) {
    // Link the Linux release independently of the build runner's glibc.
    const { rustTarget } = getNativeTargetMetadata(suffix === "linux-x64-gnu" ? "linux-x64-musl" : suffix);
    const crate = "packages/codegraph-connector";
    const args = ["build", "--locked", "--release", "--manifest-path", `${crate}/Cargo.toml`];
    if (release) args.push("--target", rustTarget);
    execFileSync("cargo", args, { stdio: "inherit", windowsHide: true });
    const target = process.env.CARGO_TARGET_DIR ?? `${crate}/target`;
    const source = path.join(target, release ? rustTarget : "", "release", connector);
    if (process.platform === "darwin") {
      execFileSync("codesign", ["--verify", "--strict", source], { stdio: "inherit", windowsHide: true });
    }
    const native = "packages/codegraph-native";
    if (release) stageConnector(suffix, source, path.join(native, "npm", suffix));
    else fs.copyFileSync(source, path.join(native, connector));
  }
}
