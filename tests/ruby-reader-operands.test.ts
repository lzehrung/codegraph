import os from "node:os";
import path from "node:path";
import fsp from "node:fs/promises";
import { expect, it } from "vitest";
import { buildProjectIndex, goToDefinition } from "../src/index.js";

it("preserves local bitmask targets while excluding operands from generated readers", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ruby-local-bitmasks-"));
  const file = path.join(root, "decoder.rb");
  const lines = [
    "class Decoder",
    "  def decode(s)",
    "    c0 = s[0].ord",
    "    c1 = s[1].ord",
    "    c2 = s[2].ord",
    "    c3 = s[3].ord",
    "    ((c0&0x07)<<18) | ((c1&0x3f)<<12) | ((c2&0x3f)<<6) | (c3&0x3f)",
    "  end",
    "end",
    "",
  ];
  try {
    await fsp.writeFile(file, lines.join("\n"));
    const index = await buildProjectIndex(root, { cache: "off", threads: 1, useNativeWorkers: false });
    for (const [name, declarationLine] of [
      ["c0", 3],
      ["c1", 4],
      ["c2", 5],
      ["c3", 6],
    ] as const) {
      const answer = await goToDefinition(index, { file, line: 7, column: lines[6]!.indexOf(name) + 1 });
      expect(answer.status).toBe("ok");
      if (answer.status !== "ok") throw new Error(`Missing ${name} local target`);
      expect(answer.definition.kind).toBe("variable");
      expect(answer.definition.range.start.line).toBe(declarationLine);
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
