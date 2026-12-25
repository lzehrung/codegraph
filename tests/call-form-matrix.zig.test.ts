import { describe } from "vitest";
import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import { registerMatrixSuite, registerScenarioSuite } from "./call-form-matrix/harness.js";
import { zigCells } from "./call-form-matrix/languages/zig.js";
import { zigScenarios } from "./call-form-matrix/scenarios/zig.js";

const suite = isNativeTreeSitterAvailable() ? describe : describe.skip;

suite("call-form matrix: Zig", () => {
  registerMatrixSuite(zigCells);
  registerScenarioSuite("zig", zigScenarios);
});
