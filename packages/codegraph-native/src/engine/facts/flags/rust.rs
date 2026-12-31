own_flags! {
    /// An attribute or derive consumes the spelling.
    OBSERVABLE = 0 => observable,
    /// A pattern binding begins before its field name.
    PREFIXED = 1 => prefixed,
    /// A trait is listed as a class.
    LIST_CLASS = 2 => list_class,
    /// An enum variant is listed as a variable.
    LIST_VARIABLE = 3 => list_variable,
    /// Published at the crate root from any module.
    ROOT_EXPORT = 4 => root_export,
    /// A call can bind an argument name again.
    REBINDS = 5 => rebinds,
}
