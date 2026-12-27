import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProjectIndex, goToDefinition, resolveExport } from "../src/index.js";
import * as pathsModule from "../src/util/paths.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

const DECLARATIONS = 200;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a name with many merged declarations", () => {
  it("is looked up with work that grows with their number, not with its square", async () => {
    const merged = Array.from({ length: DECLARATIONS }, (_, at) => `export interface Api { field${at}: string }`);
    const reader = "export const read = (api: Api) => api.field7;";
    const root = await createTempProjectRoot("cg-merged-", [
      { path: "api.ts", contents: merged.join("\n") },
      { path: "use.ts", contents: `import type { Api } from "./api";\n${reader}\n` },
    ]);
    const index = await buildProjectIndex(root, { cache: "off", logLevel: "silent" });
    const keys = vi.spyOn(pathsModule, "fileIdentityKey");

    // Several declarations answer to the name, so no one of them is its export.
    const exported = resolveExport(index, path.join(root, "api.ts"), "Api");
    // Comparing each declaration with each other one asks for the keys of their files, 40,000 times here.
    expect(keys.mock.calls.length).toBeLessThan(DECLARATIONS * 5);
    expect(exported).toBeNull();
    const column = reader.indexOf("field7") + 1;
    const member = await goToDefinition(index, { file: path.join(root, "use.ts"), line: 2, column });
    expect(member).toMatchObject({ status: "ok", definition: { localName: "field7", range: { start: { line: 8 } } } });
  });
});
