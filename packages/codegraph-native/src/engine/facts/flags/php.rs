//! Declaration properties visible only to PHP.
own_flags! {
    /// Only declared when the code around it runs: in a branch, or in the body of a function.
    CHOSEN = 0 => chosen,
    /// An autoloader that turns the name of a class into the name of a file can find it in this one.
    NAMED = 1 => named,
    /// A trait. Its code runs in the classes that use it.
    TRAIT = 2 => is_trait,
    ENUM = 3 => is_enum,
    /// Only declared if nothing else has: `if (!function_exists('App\read')) { ... }`. Whoever calls it gets it or that one.
    SPARE = 4 => is_spare,
    /// The class with the name of the file stands in the same namespace of it, so whoever loads that one has this one too.
    BESIDE = 5 => is_beside,
}
