//! Declaration marks that only C and C++ read.
own_flags! {
    /// Only a text that includes it can name it: `static`, or in a namespace without a name.
    INTERNAL = 0 => internal,
    /// It says that there is such a thing. What the thing is stands elsewhere.
    BODILESS = 1 => bodiless,
    /// A member that stands outside the body of its type or namespace.
    OUTSIDE = 2 => outside,
    /// Code calls it by the name of its type.
    CONSTRUCTOR = 3 => constructor,
    /// Another build has something else in its place.
    CHOSEN = 4 => chosen,
    /// Only a build that few make has it.
    UNUSUAL = 5 => unusual,
    /// The types of its parameters are no part of its name, as in C.
    PLAIN = 6 => plain,
    /// A template for certain arguments, which is known by them as well: `Box<int>`.
    SPECIAL = 7 => special,
    /// A part of a namespace that stands before all that its file includes of the project.
    FIRST = 8 => first,
    /// A macro that its file takes back with an `#undef`.
    UNDONE = 9 => undone,
    /// Only a class says that there is such a function, so nobody finds it but a call with an object of the class.
    FRIEND = 10 => friend,
    /// A template that no call means whose types do not fit: `KIT_ENABLE_IF(..)`, `-> decltype(..)`.
    PICKY = 11 => picky,
    /// A variable with arguments behind its name, like the call of a macro, or a function that a concept keeps from some types.
    CALLED = 12 => called,
    /// Its written type starts with `const`. For a function that is what it gives. The usual compilers
    /// alone say whether a build has this definition of a macro.
    FIXED = 13 => fixed,
    /// A function that leaves its object as it is: `int size() const`.
    READS = 14 => reads,
    /// A function with parameters for types of its own.
    TEMPLATE = 15 => template,
}
