import { describe } from "vitest";
import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import { registerMatrixSuite, registerScenarioSuite } from "./call-form-matrix/harness.js";
import { cCells } from "./call-form-matrix/languages/c.js";
import { cScenarios } from "./call-form-matrix/scenarios/c.js";

const suite = isNativeTreeSitterAvailable() ? describe : describe.skip;

suite("call-form matrix: C", () => {
  registerMatrixSuite(cCells);
  registerScenarioSuite("c", cScenarios);
});
