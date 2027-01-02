import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const RECEIPT = ".engine-build.json";
/** The language families that the Rust engine reads, each with one of its languages. */
const PORTED = {
  cfamily: "c",
  csharp: "csharp",
  go: "go",
  js: "js",
  jvm: "java",
  php: "php",
  python: "python",
  ruby: "ruby",
  rust: "rust",
  scss: "scss",
  sql: "sql",
  terraform: "terraform",
  zig: "zig",
};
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

/** Those of them that a build reads with the Rust engine. An older release has fewer. */
export async function portedFamilies(dist) {
  const { supportById } = await import(pathToFileURL(path.resolve(dist, "languages.js")).href);
  return Object.keys(PORTED).filter((family) => !supportById || supportById(PORTED[family])?.rustEngineManifests);
}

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

/** One digest for all code of a build. `index.js` alone only passes on what other files hold, so it is equal in many builds. */
export function distDigest(dist) {
  return digest(
    dist,
    filesUnder(dist, ["."]).filter((file) => file.endsWith(".js")),
  );
}

function distReceipt(root, dist) {
  return { sources: digest(root, filesUnder(root, JS_INPUTS)), outputs: distDigest(dist) };
}

/** Written at build time, never by a scorer or test runner. */
export function writeDistReceipt(root) {
  const dist = path.join(root, "dist");
  fs.writeFileSync(path.join(dist, RECEIPT), JSON.stringify(distReceipt(root, dist)) + "\n");
}

export function nativeSources(root) {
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

/**
 * Verify both built artifacts, and return what to require of each completed build: the addon, the families only it reads, and
 * those that it reads on trial in this process.
 */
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
  const { isOnlyInRust, loadedEngineAddon } = await import(pathToFileURL(path.join(dist, "engine/selection.js")).href);
  const addon = loadedEngineAddon();
  requireAddon(addon, digest, dist);
  // The TypeScript engine of an older build reads every language.
  const onlyInRust = Object.keys(PORTED).filter((family) => isOnlyInRust?.(PORTED[family]));
  const choice = path.join(dist, "engine/choice.js");
  const { engineChoice } = fs.existsSync(choice) ? await import(pathToFileURL(choice).href) : {};
  const ported = await portedFamilies(dist);
  return { ...addon, onlyInRust, ported, trials: [...(engineChoice?.().trials ?? [])] };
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
    const isRead = (addon.ported ?? Object.keys(PORTED)).includes(family) || addon.trials?.includes(family);
    const isPorted = mode === "rust" ? isRead : addon.onlyInRust.includes(family);
    const isUnported = mode === "rust" && !isPorted;
    const isExplained = isUnported ? fallback?.reason === "unported-family" && fallback.files === files : !fallback;
    const isValid = engine === (isPorted ? "rust" : "typescript") && isExplained;
    if (!isValid || !Number.isSafeInteger(files) || files < 1) {
      throw new Error(
        `ENGINE_ROUTE ${context}: ${family} answered by ${engine}, ${JSON.stringify({ files, fallback })}`,
      );
    }
  }
}
