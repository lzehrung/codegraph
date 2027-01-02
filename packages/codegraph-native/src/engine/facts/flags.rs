//! Shared declaration flags and opaque, family-owned marks.

use std::ops::{BitOr, BitOrAssign};

use super::stored::{put_varint, take_varint, Stored};

/// Two-byte alignment keeps both fields in the old six-byte slot.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub(crate) struct Flags([u16; 2]);

macro_rules! shared_flags {
    ($($(#[$doc:meta])* $name:ident = $bit:literal,)*) => {
        impl Flags {
            $($(#[$doc])* pub(crate) const $name: Self = Self::from_bits(1_u32 << $bit);)*

            #[cfg(test)]
            pub(crate) const DECLARED_BITS: &[(&str, u32)] = &[$((stringify!($name), $bit),)*];
        }
    };
}

shared_flags! {
    /// Another file can name it.
    EXPORTED = 0,
    /// Declared in the body of a type and reached through a receiver.
    MEMBER = 1,
    METHOD = 2,
    /// Inside a function or a block, or a type parameter, so no other file can name it.
    LOCAL = 3,
    TYPE_PARAMETER = 4,
    /// The text marks a name with a prefix that is not part of its spelling.
    MARKED = 5,
    /// Only code in the declaring type can name this member.
    PRIVATE = 6,
    /// Another name for the same type.
    ALIAS = 7,
    PARAMETER = 8,
    /// A callable without a body: an overload, an abstract or an interface method.
    SIGNATURE = 9,
    /// A property written in an object type or an interface.
    STRUCTURAL = 10,
    /// Declared in a file that not every build has.
    CONDITIONAL = 11,
    /// Holds a function although it is declared as a variable.
    CALLABLE = 12,
    /// Its uses find it, but no index lists it.
    UNLISTED = 13,
    /// A method that says that another one stands behind it: `abstract`, `override`.
    OVERRIDABLE = 14,
    /// A binding that names can still reach but that an implicit public surface leaves out.
    IMPLICIT_PRIVATE = 15,
    /// An assignment exports it on a way that nobody follows, so other files can have it unseen.
    HANDED_OUT = 16,
    /// The name can hold a value that nobody knows.
    LOOSE = 17,
    /// Written with `private` or `protected`, so another type cannot stand in for this one.
    GUARDED = 18,
    /// This declaration is not visible from other projects.
    INTERNAL = 19,
    /// Written with `?`, bound only on some paths, or inferred from the name of a tuple element.
    OPTIONAL = 20,
    /// A written name that can be found but is not part of a module outline.
    OUTLINE_HIDDEN = 21,
    /// A later binding or the language itself keeps outsiders from finding the name.
    REPLACED = 22,
    /// A declaration that says the other declarations of its path are parts of it.
    PART = 23,
    /// Another declaration with the same path can stand in its place.
    VARIANT = 24,
    /// Not every form that can name this declaration is modeled.
    OPEN_USES = 25,
    /// The type of a field can prove it callable after name resolution.
    CHECK_CALLABLE = 26,
    /// A member of the type, not an instance; a static method has no implicit receiver.
    STATIC = 28,
    /// A function available on a type that does not declare it.
    EXTENSION = 29,
    /// Column projection only: the declaration is inside a function.
    IN_FUNCTION = 30,
}

impl Flags {
    pub(crate) const fn from_bits(bits: u32) -> Self {
        Self([bits as u16, (bits >> 16) as u16])
    }

    pub(crate) const fn bits(self) -> u32 {
        let [low, high] = self.0;
        low as u32 | (high as u32) << 16
    }

    pub(crate) fn has(self, flag: Self) -> bool {
        self.bits() & flag.bits() != 0
    }

    pub(crate) fn remove(&mut self, flag: Self) {
        *self = Self::from_bits(self.bits() & !flag.bits());
    }
}

impl BitOr for Flags {
    type Output = Self;
    fn bitor(self, other: Self) -> Self {
        Self::from_bits(self.bits() | other.bits())
    }
}

impl BitOrAssign for Flags {
    fn bitor_assign(&mut self, other: Self) {
        *self = *self | other;
    }
}

/// Bits with no meaning except to the family that wrote them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
struct Own(u16);

/// The two fields of a declaration or table hit. Only shared flags have a public mask accessor.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub(crate) struct Properties {
    pub shared: Flags,
    own: Own,
}

impl Properties {
    pub(crate) fn has(self, flags: Flags) -> bool {
        self.shared.has(flags)
    }

    pub(crate) fn remove(&mut self, flags: Flags) {
        self.shared.remove(flags);
    }
}

impl From<Flags> for Properties {
    fn from(shared: Flags) -> Self {
        Self { shared, own: Own(0) }
    }
}

impl BitOr for Properties {
    type Output = Self;
    fn bitor(self, other: Self) -> Self {
        Self { shared: self.shared | other.shared, own: Own(self.own.0 | other.own.0) }
    }
}

impl BitOrAssign for Properties {
    fn bitor_assign(&mut self, other: Self) {
        *self = *self | other;
    }
}

impl BitOr<Flags> for Properties {
    type Output = Self;
    fn bitor(self, flags: Flags) -> Self {
        Self { shared: self.shared | flags, ..self }
    }
}

impl BitOr<Properties> for Flags {
    type Output = Properties;
    fn bitor(self, properties: Properties) -> Properties {
        properties | self
    }
}

impl BitOrAssign<Flags> for Properties {
    fn bitor_assign(&mut self, flags: Flags) {
        self.shared |= flags;
    }
}

impl Stored for Properties {
    fn put(&self, out: &mut Vec<u8>) {
        put_varint(u64::from(self.shared.bits()) | u64::from(self.own.0) << 32, out);
    }
    fn take(from: &mut &[u8]) -> Option<Self> {
        let bits = take_varint(from, 48)?;
        Some(Self { shared: Flags::from_bits(bits as u32), own: Own((bits >> 32) as u16) })
    }
}

/// A capability to read an individual private mark. Only the family tables below can mint one.
#[derive(Clone, Copy)]
pub(crate) struct Mark(u16);

impl Mark {
    fn is_set(self, properties: Properties) -> bool {
        properties.own.0 & self.0 != 0
    }
}

impl From<Mark> for Properties {
    fn from(mark: Mark) -> Self {
        Self { shared: Flags::default(), own: Own(mark.0) }
    }
}

impl BitOr<Mark> for Flags {
    type Output = Properties;
    fn bitor(self, mark: Mark) -> Properties {
        Properties { shared: self, own: Own(mark.0) }
    }
}

impl BitOrAssign<Mark> for Properties {
    fn bitor_assign(&mut self, mark: Mark) {
        self.own.0 |= mark.0;
    }
}

impl BitOr<Mark> for Properties {
    type Output = Self;
    fn bitor(mut self, mark: Mark) -> Self {
        self |= mark;
        self
    }
}

macro_rules! own_flags {
    ($($(#[$doc:meta])* $name:ident = $bit:literal => $has:ident,)*) => {
        $($(#[$doc])* pub(crate) const $name: super::Mark = super::Mark(1_u16 << $bit);)*
        $(pub(crate) fn $has(properties: super::Properties) -> bool { $name.is_set(properties) })*
        #[cfg(test)]
        pub(in crate::engine::facts) const BITS: &[(&str, u32)] = &[$((stringify!($name), $bit),)*];
    };
}

pub(crate) mod cpp;
pub(crate) mod csharp;
pub(crate) mod ecma;
pub(crate) mod go;
pub(crate) mod jvm;
pub(crate) mod php;
pub(crate) mod python;
pub(crate) mod ruby;
pub(crate) mod rust;
pub(crate) mod scss;
pub(crate) mod sql;
pub(crate) mod swift;
pub(crate) mod terraform;
pub(crate) mod zig;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_family_has_distinct_private_bits() {
        for family in [
            cpp::BITS,
            csharp::BITS,
            ecma::BITS,
            go::BITS,
            jvm::BITS,
            php::BITS,
            python::BITS,
            ruby::BITS,
            rust::BITS,
            scss::BITS,
            sql::BITS,
            swift::BITS,
            terraform::BITS,
            zig::BITS,
        ] {
            let mut seen = 0_u16;
            for &(name, bit) in family {
                assert!(bit < u16::BITS, "{name} exceeds the private mark width");
                let mask = 1_u16 << bit;
                assert_eq!(seen & mask, 0, "{name} shares bit {bit}");
                seen |= mask;
            }
        }
    }

    #[test]
    fn stored_fields_keep_the_highest_bit_of_each_word() {
        let properties = Properties { shared: Flags::from_bits(1 << 31) | Flags::EXPORTED, own: Own(1 << 15) };
        let mut bytes = Vec::new();
        (properties, 41_u32).put(&mut bytes);
        assert_eq!(<(Properties, u32)>::take(&mut bytes.as_slice()), Some((properties, 41)));
    }
}
