import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

/** Simulate an operating system read refusal with stat and discovery unchanged, also as a CLI preload. */
export function denyRead(file) {
  const target = path.resolve(file);
  const { open, readFile } = fs;
  const guard =
    (read) =>
    async (name, ...args) => {
      if (typeof name === "string" && path.resolve(name) === target) {
        throw Object.assign(new Error(`EACCES: journey read refused: ${file}`), { code: "EACCES", path: file });
      }
      return await read(name, ...args);
    };
  fs.open = guard(open);
  fs.readFile = guard(readFile);
  syncBuiltinESMExports();
  return () => {
    fs.open = open;
    fs.readFile = readFile;
    syncBuiltinESMExports();
  };
}

if (process.env.CODEGRAPH_JOURNEY_UNREADABLE) denyRead(process.env.CODEGRAPH_JOURNEY_UNREADABLE);

/** Hold one CLI process just after its first read of the target, while a later process changes it. */
if (process.env.CODEGRAPH_JOURNEY_GATE && process.send) {
  const target = path.resolve(process.env.CODEGRAPH_JOURNEY_GATE);
  let held = false;
  async function gate(name) {
    if (held || typeof name !== "string" || path.resolve(name) !== target) return;
    held = true;
    const resume = new Promise((resolve) => process.once("message", resolve));
    process.send("read");
    await resume;
    process.disconnect();
  }
  const { open, readFile } = fs;
  fs.open = async (name, ...args) => {
    const handle = await open(name, ...args);
    if (typeof name === "string" && path.resolve(name) === target) {
      const read = handle.readFile.bind(handle);
      handle.readFile = async (...args) => {
        const result = await read(...args);
        await gate(name);
        return result;
      };
    }
    return handle;
  };
  fs.readFile = async (name, ...args) => {
    const result = await readFile(name, ...args);
    await gate(name);
    return result;
  };
  syncBuiltinESMExports();
}
