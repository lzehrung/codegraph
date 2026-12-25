import { describe } from "vitest";
import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import { registerMatrixSuite, registerScenarioSuite } from "./call-form-matrix/harness.js";
import { rustCells } from "./call-form-matrix/languages/rust.js";
import { rustScenarios } from "./call-form-matrix/scenarios/rust.js";

const suite = isNativeTreeSitterAvailable() ? describe : describe.skip;

suite("call-form matrix: Rust", () => {
  registerMatrixSuite(rustCells);
  registerScenarioSuite("rust", rustScenarios);
});
