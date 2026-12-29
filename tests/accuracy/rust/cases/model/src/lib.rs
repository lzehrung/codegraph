pub mod flat;
pub mod legacy;
#[path = "alternate.rs"]
mod named;
pub mod inline { pub fn /*#inside*/inside() -> i32 { 3 } }
mod extensions;

pub use crate::flat::{/*@record*/Record as Item, /*@choice*/Choice};
pub use crate::named::/*@alternate*/alternate;
pub use crate::inline::*;

pub fn layouts() -> i32 {
    self::flat::/*@leaf*/child::/*@deep*/deep() + legacy::/*@legacy*/legacy() + /*@inside*/inside()
}

#[cfg(feature = "ordinary")]
pub fn /*#enabled*/enabled() -> i32 { 4 }
#[cfg(not(feature = "ordinary"))]
pub fn enabled() -> i32 { -4 }
pub fn configured() -> i32 { /*@enabled*/enabled() }

#[cfg(test)]
mod tests {
    #[test]
    fn unit() { assert_eq!(super::/*@enabled*/enabled(), 4); }
}
