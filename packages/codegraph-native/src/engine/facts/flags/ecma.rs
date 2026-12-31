own_flags! {
    /// The private members prevent structural substitution.
    NOMINAL = 0 => nominal,
    /// The head owns the uses of a computed method key but not its calls.
    COMPUTED_KEY = 1 => computed_key,
}
