pub mod model;

pub fn ping() -> i32 { 0 } // @def root_ping=ping

pub mod inline_outer {
    pub fn ping() -> i32 { 7 } // @def inline_ping=ping
    pub mod inner {
        use super::super::ping as root_ping; // @goto root_ping=ping @known-gap wrong_rust_inline_super_parent observed=inline_ping
        pub fn call() -> i32 { root_ping() + super::ping() }
    }
}

pub fn blocky() -> i32 {
    {
        use crate::model::ping;
        ping() // @goto model_ping=ping @known-gap wrong_rust_block_import observed=inline_ping
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn t() { ping(); } // @goto root_ping=ping @known-gap wrong_rust_inline_glob observed=inline_ping
}
