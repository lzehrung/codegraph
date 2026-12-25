import { describe } from "vitest";
import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import { registerMatrixSuite, registerScenarioSuite } from "./call-form-matrix/harness.js";
import { kotlinCells } from "./call-form-matrix/languages/kotlin.js";
import { kotlinScenarios } from "./call-form-matrix/scenarios/kotlin.js";

const suite = isNativeTreeSitterAvailable() ? describe : describe.skip;

suite("call-form matrix: Kotlin", () => {
  registerMatrixSuite(kotlinCells);
  registerScenarioSuite("kotlin", kotlinScenarios);
});
