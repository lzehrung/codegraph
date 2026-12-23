use super::*;

pub fn run() -> i32 {
    ping() // @goto legacyPing @ref legacyPing @not-ref modernPing @not-ref rootPing @not-ref siblingPing
}

pub mod deep {
    use super::super::ping as outer; // @goto legacyPing=ping @ref legacyPing @not-ref modernPing @not-ref rootPing @not-ref siblingPing
    pub fn run_deep() -> i32 {
        outer() // @goto legacyPing=outer @ref legacyPing
    }
}
