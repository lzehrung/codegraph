//! Declaration marks that only Ruby reads.
own_flags! {
    /// A module, which others include, and no class.
    MIXIN = 0 => mixin,
    /// A later definition of the name in the same file takes its place.
    REPLACED = 1 => replaced,
    /// The word `attr_accessor :size` makes `size=` as well.
    WRITES = 2 => writes,
    /// `attr_writer :size` makes no `size`.
    ONLY_WRITES = 3 => only_writes,
    /// The method hands its block on, so the block can run for another object.
    HANDS_ON = 4 => hands_on,
    /// This part of a module only holds other modules, and nothing that somebody takes from the module itself.
    NESTS = 5 => nests,
    /// A word such as `attr_reader :size` makes the method.
    MADE = 6 => made,
    /// Its `super` without arguments passes the keywords on by their names.
    PASSES_ALL = 7 => passes_all,
    /// `/(?<year>\d+)/ =~ text` writes the variable by the name in the pattern.
    CAPTURED = 8 => captured,
    /// `alias run go` gives a method of the class a second name.
    SECOND = 9 => second,
    /// The name ends with `=`, which the token does not: `def size=(value)`.
    SETS = 10 => sets,
    /// `module_function` makes it a method of the module itself as well.
    FUNCTION = 11 => function,
    /// Only code of the object itself can call it: `private`.
    HIDDEN = 12 => hidden,
    /// The class and its objects have it: `class_attribute :size`.
    BOTH = 13 => both,
    /// A later word takes that back: `public :size`.
    SHOWN = 14 => shown,
    /// Only code of its class and of those below can call it: `protected`.
    PROTECTED = 15 => protected,
}
