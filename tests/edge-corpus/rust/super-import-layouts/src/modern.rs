pub mod checks;

pub fn ping() -> i32 { 3 } // @def modernPing=ping @coverage modernPing complete @rename modernPing safe

pub mod inline {
    use super::{ping as wrapped}; // @goto modernPing=ping @ref modernPing @not-ref rootPing @not-ref siblingPing @not-ref legacyPing
    pub fn run() -> i32 {
        wrapped() // @goto modernPing=wrapped @ref modernPing
    }
}
