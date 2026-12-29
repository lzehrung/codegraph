import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { buildProjectIndex, findReferences, goToDefinition, type ProjectIndex } from "../src/index.js";
import { normalizePath } from "../src/util/paths.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

const options = { logLevel: "silent", threads: 1, useNativeWorkers: false } as const;
afterEach(() => vi.unstubAllEnvs());

async function target(index: ProjectIndex, file: string, line: number, column: number) {
  const result = await goToDefinition(index, { file, line, column });
  if (result.status !== "ok") return result.status;
  const { definition } = result;
  return `${path.basename(definition.file)}:${definition.range.start.line}`;
}

it("respects shadowing, guard and closure scopes and leaves custom macro tokens open", async () => {
  const contents = [
    "fn read(x: i32) {",
    "    let x = x + 1;",
    "    if let Some(x) = Some(x) {",
    "        let get = || x;",
    "    } else { consume(x); }",
    "    custom!(x);",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-scope-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  vi.stubEnv("CODEGRAPH_RUST_RUSTLANG", "1");
  const index = await buildProjectIndex(root, options);
  expect(index.buildReport?.engine?.families.rust?.engine).toBe("rust");
  expect(await target(index, file, 2, 13)).toBe("lib.rs:1");
  expect(await target(index, file, 3, 27)).toBe("lib.rs:2");
  expect(await target(index, file, 4, 22)).toBe("lib.rs:3");
  expect(await target(index, file, 5, 22)).toBe("lib.rs:2");
  expect(await target(index, file, 6, 13)).toBe("not_found");
  const refs = await findReferences(index, { file, line: 2, column: 9 });
  expect(refs.status === "ok" && refs.referenceCoverage.state).toBe("partial");
  vi.stubEnv("CODEGRAPH_ENGINE", "typescript");
  const legacy = await buildProjectIndex(root, options);
  expect(legacy.buildReport?.engine?.families.rust?.engine).toBe("typescript");
});
