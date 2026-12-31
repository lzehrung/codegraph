import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { nativeTargetSuffixForPlatform } from "./platform.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

function isMusl() {
  return process.platform === "linux" && !process.report?.getReport()?.header?.glibcVersionRuntime;
}

function platformPackageSuffix() {
  const linuxAbi = isMusl() ? "musl" : "gnu";
  return nativeTargetSuffixForPlatform(process.platform, process.arch, linuxAbi);
}

function findLocalNativeBinary() {
  const suffix = platformPackageSuffix();
  if (!suffix) return null;
  const expectedName = `index.${suffix}.node`;
  const files = fs.readdirSync(__dirname);
  const binary = files.find((file) => file === expectedName);
  return binary ? path.join(__dirname, binary) : null;
}

function loadBinding() {
  const localBinary = findLocalNativeBinary();
  if (localBinary) return require(localBinary);

  const suffix = platformPackageSuffix();
  if (suffix) {
    try {
      return require(`@lzehrung/codegraph-native-${suffix}`);
    } catch {
      // Fall through to the final error below.
    }
  }

  throw new Error(
    "Codegraph native addon is unavailable for this platform. Build it locally with `npm run build:native` or install a published native package for this target.",
  );
}

const binding = loadBinding();

export const EngineGeneration = binding.EngineGeneration;
export const EngineUpdate = binding.EngineUpdate;
export const engineEdgeLabels = binding.engineEdgeLabels;
export const engineLayout = binding.engineLayout;
export const NativeExclusiveLock = binding.NativeExclusiveLock;
export const tryLockExclusive = binding.tryLockExclusive;
export const parseSyntaxTree = binding.parseSyntaxTree;
export const extractLanguage = binding.extractLanguage;
export const querySetCompileCount = binding.querySetCompileCount;
export const registerQuerySet = binding.registerQuerySet;
export const runImportsQueryCompact = binding.runImportsQueryCompact;
export const runLanguageQueries = binding.runLanguageQueries;
export const runQuery = binding.runQuery;
export const tokenizeDuplicateSource = binding.tokenizeDuplicateSource;
export const supportedLanguageIds = binding.supportedLanguageIds;
export default binding;
