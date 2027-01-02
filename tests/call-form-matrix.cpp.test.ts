import { describe } from "vitest";
import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import { registerMatrixSuite, registerScenarioSuite } from "./call-form-matrix/harness.js";
import { cppCellsForEngine } from "./call-form-matrix/languages/cpp.js";
import { cppScenarios } from "./call-form-matrix/scenarios/cpp.js";
import { PREFERS_RUST } from "./helpers/engine.js";

const suite = isNativeTreeSitterAvailable() ? describe : describe.skip;

suite("call-form matrix: C++", () => {
  registerMatrixSuite(cppCellsForEngine(PREFERS_RUST));
  registerScenarioSuite("cpp", cppScenarios);
});
