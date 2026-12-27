import fsp from "node:fs/promises";
import path from "node:path";
import { mkTmpDir } from "./filesystem.js";

/** The Git children `run` starts, by subcommand, from Git's own trace. */
export async function gitCommandsOf(run: () => Promise<unknown>, option?: string): Promise<string[]> {
  const traceDirectory = await mkTmpDir("cg-git-trace-");
  const traceFile = path.join(traceDirectory, "trace.log");
  const previous = process.env.GIT_TRACE;
  process.env.GIT_TRACE = traceFile;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = previous;
  }
  try {
    const trace = await fsp.readFile(traceFile, "utf8").catch(() => "");
    return Array.from(trace.matchAll(/trace: built-in: git (\S+)([^\r\n]*)/g))
      .filter((match) => !option || match[2]?.split(" ").includes(option))
      .map((match) => match[1]!)
      .sort();
  } finally {
    await fsp.rm(traceDirectory, { recursive: true, force: true });
  }
}
