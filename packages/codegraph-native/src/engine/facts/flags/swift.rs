//! Visibility and dispatch facts for Swift.
own_flags! {
    FILE_PRIVATE = 0 => file_private,
    GENERIC = 1 => generic,
    REQUIREMENT = 2 => requirement,
    IN_EXTENSION = 3 => in_extension,
    CONSTRAINED = 4 => constrained,
    ENUM_CASE = 5 => enum_case,
    IN_ARM = 6 => in_arm,
    STORED = 7 => stored,
    WRAPPER = 8 => wrapper,
    GENERATED = 9 => generated,
}
