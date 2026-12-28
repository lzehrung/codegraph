import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const RECEIPT = ".engine-build.json";
const JS_INPUTS = [
  "src",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "scripts/bundle-cli.mjs",
  "scripts/bundle-cli-lib.mjs",
  "scripts/generate-cache-epochs.mjs",
  "scripts/cache-epochs-lib.mjs",
];

function filesUnder(root, entries) {
  const files = [];
  function visit(name, directory) {
    if (!directory) {
      files.push(name);
      return;
    }
    for (const entry of fs.readdirSync(path.join(root, name), { withFileTypes: true })) {
      visit(`${name}/${entry.name}`, entry.isDirectory());
    }
  }
  for (const name of entries) visit(name, fs.statSync(path.join(root, name)).isDirectory());
  return files.sort();
}

function digest(root, files) {
  const hash = createHash("sha256");
  for (const name of files) {
    const bytes = fs.readFileSync(path.join(root, name));
    hash.update(`${name}\0${bytes.length}\0`).update(bytes);
  }
  return hash.digest("hex");
}

function distReceipt(root, dist) {
  const outputs = filesUnder(dist, ["."]).filter((file) => file.endsWith(".js"));
  return { sources: digest(root, filesUnder(root, JS_INPUTS)), outputs: digest(dist, outputs) };
}

/** Written at build time, never by a scorer or test runner. */
export function writeDistReceipt(root) {
  const dist = path.join(root, "dist");
  fs.writeFileSync(path.join(dist, RECEIPT), JSON.stringify(distReceipt(root, dist)) + "\n");
}

function nativeSources(root) {
  const native = path.join(root, "packages/codegraph-native");
  // FNV-1a in build.rs, using the same relative names and bytes, independent of the loaded addon.
  let hash = 0xcbf29ce484222325n;
  const feed = (bytes) => {
    for (const byte of bytes) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  };
  for (const name of filesUnder(native, ["Cargo.lock", "Cargo.toml", "build.rs", "src"])) {
    feed(Buffer.from(name));
    feed(fs.readFileSync(path.join(native, name)));
  }
  return hash.toString(16).padStart(16, "0");
}

function requireAddon(addon, digest, context) {
  if (!addon || addon.digest !== digest || !Number.isSafeInteger(addon.layout) || addon.layout < 1) {
    throw new Error(
      `ENGINE_ADDON ${context}: expected addon from checkout (${digest}), got ${JSON.stringify(addon) ?? "none"}. Run npm run build.`,
    );
  }
}

/** Verify both built artifacts, and return the addon identity to require of each completed build. */
export async function verifyCheckout(dist) {
  dist = path.resolve(dist);
  const root = path.dirname(dist);
  const receiptPath = path.join(dist, RECEIPT);
  if (!fs.existsSync(receiptPath)) throw new Error(`ENGINE_DIST missing ${receiptPath}. Run npm run build.`);
  const expected = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  const found = distReceipt(root, dist);
  if (expected.sources !== found.sources || expected.outputs !== found.outputs) {
    throw new Error(`ENGINE_DIST ${dist} does not match its checkout. Run npm run build.`);
  }
  const digest = nativeSources(root);
  const { loadedEngineAddon } = await import(pathToFileURL(path.join(dist, "engine/selection.js")).href);
  const addon = loadedEngineAddon();
  requireAddon(addon, digest, dist);
  return addon;
}

/**
 * The engine that builds of this process ask for. Scripts name it in what they write.
 *
 * @returns {"rust" | "typescript"}
 */
export const engineMode = () => (process.env.CODEGRAPH_ENGINE?.trim() === "typescript" ? "typescript" : "rust");

/** Require observed ownership, not just an environment switch. Unknown reasons are not fallbacks. */
export function requireEngineReport(report, addon, mode, context, families = []) {
  const evidence = report?.engine;
  if (!evidence?.families) throw new Error(`ENGINE_ROUTE ${context}: missing engine build report`);
  requireAddon(evidence.addon, addon.digest, context);
  if (evidence.addon.layout !== addon.layout) throw new Error(`ENGINE_ADDON ${context}: inconsistent layout`);
  for (const family of families) {
    if (!Object.hasOwn(evidence.families, family)) throw new Error(`ENGINE_ROUTE ${context}: missing ${family} route`);
  }
  for (const [family, { engine, files, fallback }] of Object.entries(evidence.families)) {
    // These variables are for runs like these, while the engine learns the language.
    const trials = { python: "CODEGRAPH_RUST_PYTHON", csharp: "CODEGRAPH_RUST_CSHARP" };
    const ported = family === "js" || family === "go" || process.env[trials[family]] === "1";
    const permitted = ported
      ? ["resolver-options", "unported-family"].includes(fallback?.reason)
      : fallback?.reason === "unported-family";
    const valid =
      mode !== "rust"
        ? engine === "typescript" && !fallback
        : (engine === "rust" && ported && !fallback) ||
          (engine === "typescript" && permitted && fallback.files === files);
    if (!valid || !Number.isSafeInteger(files) || files < 1) {
      throw new Error(
        `ENGINE_ROUTE ${context}: ${family} answered by ${engine}, ${JSON.stringify({ files, fallback })}`,
      );
    }
  }
}
