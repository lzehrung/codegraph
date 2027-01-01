import { describe } from "vitest";
import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import { registerMatrixSuite, registerScenarioSuite } from "./call-form-matrix/harness.js";
import { zigCells } from "./call-form-matrix/languages/zig.js";
import { zigScenarios } from "./call-form-matrix/scenarios/zig.js";
import type { MatrixCell } from "./call-form-matrix/types.js";
import { isInRust } from "./helpers/engine.js";

const suite = isNativeTreeSitterAvailable() ? describe : describe.skip;

function rustCell(cell: MatrixCell): MatrixCell {
  if (cell.targetOccurrence || cell.decoyOccurrence) {
    // A written receiver separates both same-named declarations, including fields.
    const { knownGap: _gap, targetOccurrence: _target, decoyOccurrence: _decoy, ...proven } = cell;
    return proven;
  }
  if (cell.callForm !== "imported-alias" || !cell.edge || cell.expected === "not_found") return cell;
  // The alias owns its references. The graph still calls the original, never the decoy.
  const { edge, ...alias } = cell;
  return {
    ...alias,
    expected: { file: cell.use.file, line: 1, token: cell.use.token },
    extraEdges: [
      { ...edge, toFile: cell.expected.file, toName: cell.expected.token },
      { ...edge, toFile: cell.decoy.file, toName: cell.decoy.token, absent: true },
    ],
  };
}

suite("call-form matrix: Zig", () => {
  registerMatrixSuite(isInRust("zig") ? zigCells.map(rustCell) : zigCells);
  registerScenarioSuite("zig", zigScenarios);
});
