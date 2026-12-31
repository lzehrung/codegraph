import fs from "node:fs";
import { pathToFileURL } from "node:url";

// A change to a generated report or a non-prose input still needs the code gate.
export function firstCodePath(paths) {
  return paths.find((file) => {
    if (file.startsWith("docs/coverage/") || file.startsWith("docs/benchmarks/fixture-snapshot")) return true;
    if (file === "docs/benchmarks/README.md") return true; // contains generated benchmark results
    if (file.startsWith("site/") || file.startsWith("changes/unreleased/") || file.startsWith("assets/")) return false;
    return !file.endsWith(".md") || (file.includes("/") && !file.startsWith("docs/"));
  });
}

// Native code and what puts the published packages together. A change here also installs those packages and asks them.
const PACKAGE_INPUTS = [
  /^package(-lock)?\.json$/,
  /^packages\/[^/]+\/package\.json$/,
  /^packages\/codegraph-(native|connector)\//,
  /^src\/native\//,
  /^scripts\/(certification\/|(stage|build|bundle|prepare)-|native-targets-lib\.mjs$|pr-paths\.mjs$)/,
  /^\.github\/workflows\/on-demand-ci\.yml$/,
];

export function firstPackagePath(paths) {
  return paths.find((file) => PACKAGE_INPUTS.some((input) => input.test(file)));
}

// CI supplies a NUL-delimited git diff with rename detection turned off, so both paths count.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const paths = fs.readFileSync(0, "utf8").split("\0").filter(Boolean);
  console.log(`code=${Boolean(firstCodePath(paths))}`);
  console.log(`installed=${Boolean(firstPackagePath(paths))}`);
}
