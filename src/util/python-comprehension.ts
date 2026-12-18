/** Python comprehension node types. Each binds its loop variables in a scope of its own, as a nested function does. */
export const PYTHON_COMPREHENSION_TYPES: readonly string[] = [
  "list_comprehension",
  "set_comprehension",
  "dictionary_comprehension",
  "generator_expression",
];
