import { describe } from "vitest";
import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import { registerMatrixSuite, registerScenarioSuite } from "./call-form-matrix/harness.js";
import { javaCells } from "./call-form-matrix/languages/java.js";
import { javaScenarios } from "./call-form-matrix/scenarios/java.js";

const suite = isNativeTreeSitterAvailable() ? describe : describe.skip;

suite("call-form matrix: Java", () => {
  registerMatrixSuite(javaCells);
  registerScenarioSuite("java", javaScenarios);
});
