import { describe } from "vitest";
import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import { registerMatrixSuite, registerScenarioSuite } from "./call-form-matrix/harness.js";
import { rubyCells } from "./call-form-matrix/languages/ruby.js";
import { rubyScenarios } from "./call-form-matrix/scenarios/ruby.js";

const suite = isNativeTreeSitterAvailable() ? describe : describe.skip;

suite("call-form matrix: Ruby", () => {
  registerMatrixSuite(rubyCells);
  registerScenarioSuite("ruby", rubyScenarios);
});
