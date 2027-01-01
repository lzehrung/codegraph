import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function invoke(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 48 * 1024 * 1024,
    timeout: 75_000,
    ...options,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status === null) throw new Error(`${command} exited with ${result.signal}`);
  return result;
}

export function checked(command, args) {
  const result = invoke(command, args);
  if (result.status) throw new Error(`${command}: ${result.stderr}`);
  return result.stdout;
}

export function install(root, input) {
  for (const [file, text] of Object.entries({ ...input.files, ...input.support })) {
    if (!file.split("/").every((part) => part !== "." && part !== ".." && /^[\w .+-]+$/.test(part))) {
      throw new Error(`Invalid Swift input path: ${file}`);
    }
    const absolute = path.join(root, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, text);
  }
}

const vendor = "/opt/numerics/Sources";
const cache = "/work/swift-cache";
const errorPattern = /^(.+?):(\d+):(\d+): error: (.+)$/gm;
function diagnostics(stderr, root, mod, files) {
  const errors = [...stderr.matchAll(errorPattern)].map(([, file, line, column, message]) => ({
    file: file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file,
    line: Number(line),
    column: Number(column),
    message,
  }));
  return errors.length ? errors : [{ file: files[0] ?? mod, message: stderr.trim().slice(0, 400) }];
}

export function compile(input, root, { index = true, run = false } = {}) {
  const scratch = fs.mkdtempSync("/work/swift-build-");
  const common = ["-module-cache-path", cache, "-I", scratch, "-no-color-diagnostics"];
  if (input.shim) common.push("-I", path.join(root, input.shim));
  if (input.numerics) common.push("-I", `${vendor}/_NumericsShims/include`);
  const errors = {};
  const records = [];
  try {
    if (input.numerics) {
      const real = `${vendor}/RealModule`;
      checked("swiftc", [
        "-frontend",
        "-emit-module",
        "-parse-as-library",
        "-module-name",
        "RealModule",
        ...common,
        "-o",
        `${scratch}/RealModule.swiftmodule`,
        ...fs
          .readdirSync(real)
          .filter((file) => file.endsWith(".swift"))
          .sort()
          .map((file) => `${real}/${file}`),
      ]);
    }
    for (const [i, { name, files, version }] of input.modules.entries()) {
      // The frontend does not inherit the driver's plugin paths. Never pass a project flag or build manifest.
      const args = ["-frontend", ...common, "-module-name", name, "-swift-version", version, "-package-name", "Corpus"];
      if (!files.some((file) => path.basename(file) === "main.swift")) args.push("-parse-as-library");
      const sources = files.map((file) => path.join(root, file));
      const store = `${scratch}/index-${i}`;
      const storeArgs = index
        ? [
            "-index-store-path",
            store,
            "-index-include-locals",
            "-index-ignore-stdlib",
            "-index-ignore-clang-modules",
            ...sources.flatMap((_, n) => ["-index-unit-output-path", `${scratch}/index-${n}.o`]),
          ]
        : [];
      const typed = invoke("swiftc", [...args, "-typecheck", ...storeArgs, ...sources]);
      if (typed.status) {
        errors[name] = diagnostics(typed.stderr, root, name, files);
        continue;
      }
      if (index) records.push(checked("/opt/swift-index", [store, `${root}/`]));
      if (i < input.modules.length - 1) {
        const module = invoke("swiftc", [...args, "-emit-module", "-o", `${scratch}/${name}.swiftmodule`, ...sources]);
        if (module.status) errors[name] = diagnostics(module.stderr, root, name, files);
      }
    }
    let output;
    if (run && !Object.keys(errors).length) {
      if (input.modules.length !== 1) throw new Error("Only generated single-module programs may execute");
      const [{ name, files, version }] = input.modules;
      const exe = `${scratch}/program`;
      const built = invoke("swiftc", [
        "-O",
        "-module-name",
        name,
        "-swift-version",
        version,
        ...common,
        "-o",
        exe,
        ...files.map((file) => path.join(root, file)),
      ]);
      if (built.status) errors.link = diagnostics(built.stderr, root, "link", files);
      else {
        const executed = invoke(exe, [], { timeout: 3000, cwd: scratch });
        output = [executed.status, executed.stdout, executed.stderr];
      }
    }
    return { errors, records, output };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
