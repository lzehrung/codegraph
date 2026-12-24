pub mod model; // @def file_module=model
mod orphan;

pub fn ping() -> i32 { 0 } // @def root_ping=ping
use crate::model::ping as delegated;
fn helper() -> i32 { 1 } // @def outside_helper=helper
struct Option; // @def outer_option=Option
macro_rules! announce { () => { 1 } } // @def announce

fn outside() -> i32 {
    ping() + helper() // @goto root_ping=ping @goto outside_helper=helper @not-ref inline_ping
}

pub mod inline_outer {
    pub fn ping() -> i32 { 7 } // @def inline_ping=ping
    pub mod inner {
        use super::super::ping as root_ping; // @goto root_ping=ping
        pub fn call() -> i32 { root_ping() + super::ping() }
    }
}

pub fn blocky() -> i32 {
    {
        use crate::model::ping;
        ping() // @goto model_ping=ping
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn helper() -> i32 { 2 } // @def inside_helper=helper
    fn t() { ping(); } // @goto root_ping=ping @ref root_ping
    fn local_t() { helper(); } // @goto inside_helper=helper
    fn forwarded_t() { delegated(); } // @goto model_ping=delegated
    mod nested {
        use super::helper;
        fn t() { helper(); } // @goto inside_helper=helper
    }
}

#[cfg(test)]
mod explicit_tests {
    use super::ping; // @goto root_ping=ping @ref root_ping
    fn t() { ping(); } // @ref root_ping
}

#[cfg(test)]
mod independent_tests {
    fn t(_: Option<u8>) { // @goto not_found=Option @not-ref outer_option
        announce!(); // @goto announce @ref announce
    }
}

struct Shape; // @def shape=Shape
fn globbed() {} // @def globbed @coverage globbed complete @rename globbed safe
fn private_parent() {} // @def private_parent
type Count = u8; // @def outside_count=Count
#[cfg(unix)]
type Width = u32; // @def unix_width=Width
#[cfg(not(unix))]
type Width = u16; // @def other_width=Width
fn width(_: Width) {} // @goto not_found=Width @not-ref unix_width @not-ref other_width
fn pointer(ptr: *const u8) -> *const u8 { // @def pointer_parameter=ptr
    use core::ptr;
    unsafe { ptr::read(&ptr) } // @ref pointer_parameter
}
fn outside_count(_: Count) {} // @goto outside_count=Count
fn leading_path(_: ::core::option::Option<u8>) {} // @not-ref outer_option

mod count_scope {
    type Count = u16; // @def inside_count=Count
    fn inside_count(_: Count) {} // @goto inside_count=Count
}

#[cfg(test)]
mod macro_and_glob {
    use super::*;
    use std::io::*;
    fn run_macro() {
        assert_eq!(core::mem::size_of::<Shape>(), 0); // @goto shape=Shape @ref shape
    }
    fn run() { globbed(); } // @goto globbed @ref globbed
}

mod block_glob {
    pub fn helper() -> i32 { 4 } // @def globbed_helper=helper
    pub struct Option; // @def block_option=Option
}

fn block_glob_shadow() -> i32 {
    let before = helper(); // @goto outside_helper=helper @not-ref globbed_helper
    let after = {
        use crate::block_glob::*;
        mod isolated {
            fn read(_: Option<u8>) {} // @goto not_found=Option @not-ref block_option
        }
        helper() // @goto globbed_helper=helper @ref globbed_helper @not-ref outside_helper
    };
    before + after
}

fn unindexed_block_glob() {
    use std::io::*;
    globbed(); // @goto globbed @ref globbed
}

fn file_block_glob() -> i32 {
    use crate::model::*;
    ping() // @goto model_ping=ping @known-gap wrong_rust_block_glob_of_a_file observed=root_ping
}

pub enum Mode { Parallel, Sequential }

#[cfg(test)]
mod grouped_path {
    use crate::{model::{ping as model_ping}}; // @goto file_module=model
    fn run() { model_ping(); }
}