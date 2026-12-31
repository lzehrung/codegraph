own_flags! {
    /// A value type with special rules for absence.
    VALUE_TYPE = 0 => value_type,
    /// Takes the place of a member of a base type.
    OVERRIDES = 1 => overrides,
    /// An external framework can find this declaration by its spelling.
    MAPPED = 2 => mapped,
    /// The compiler or a generator derives names from this declaration.
    GENERATED = 3 => generated,
}
