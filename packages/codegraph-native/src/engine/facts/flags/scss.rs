//! Possible writes to slots declared in a different sheet.
own_flags! {
    FLOW = 0 => flow,
    AFTER_IMPORTS = 1 => after_imports,
    // A namespace supplied by the module path, not by an editable alias.
    INFERRED = 2 => inferred,
}
