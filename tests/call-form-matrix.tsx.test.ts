import { describe } from "vitest";
import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import { registerMatrixSuite, registerScenarioSuite } from "./call-form-matrix/harness.js";
import { tsxCells } from "./call-form-matrix/languages/tsx.js";
import { tsxScenarios } from "./call-form-matrix/scenarios/tsx.js";

const suite = isNativeTreeSitterAvailable() ? describe : describe.skip;

suite("call-form matrix: TSX", () => {
  registerMatrixSuite(tsxCells);
  registerScenarioSuite("tsx", tsxScenarios);
});
