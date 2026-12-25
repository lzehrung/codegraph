import { describe } from "vitest";
import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import { registerMatrixSuite, registerScenarioSuite } from "./call-form-matrix/harness.js";
import { jsCells } from "./call-form-matrix/languages/js.js";
import { jsScenarios } from "./call-form-matrix/scenarios/js.js";

const suite = isNativeTreeSitterAvailable() ? describe : describe.skip;

suite("call-form matrix: JavaScript", () => {
  registerMatrixSuite(jsCells);
  registerScenarioSuite("js", jsScenarios);
});
