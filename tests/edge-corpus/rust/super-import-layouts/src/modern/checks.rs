pub use super::{ping as invoke}; // @goto modernPing=ping @ref modernPing @not-ref rootPing @not-ref siblingPing @not-ref legacyPing

pub fn run() -> i32 {
    invoke() // @goto modernPing=invoke @ref modernPing
}
