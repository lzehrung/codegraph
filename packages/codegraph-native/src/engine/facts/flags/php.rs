//! Declaration properties visible only to PHP.
own_flags! {
    /// Only declared when the code around it runs: in a branch, or in the body of a function.
    CHOSEN = 0 => chosen,
    /// An autoloader that turns the name of a class into the name of a file can find it in this one.
    NAMED = 1 => named,
    /// A trait. Its code runs in the classes that use it.
    TRAIT = 2 => is_trait,
    ENUM = 3 => is_enum,
    /// A parameter of a constructor that is a property as well.
    PROMOTED = 4 => promoted,
}
