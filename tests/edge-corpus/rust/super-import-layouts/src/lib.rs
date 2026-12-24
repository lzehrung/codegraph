pub mod modern;
pub mod legacy;
pub mod sibling;

pub fn ping() -> i32 { 1 } // @def rootPing=ping @coverage rootPing complete

pub struct Error; // @def localError=Error @rename localError unsafe doubt=src/lib.rs:9:35
pub fn own_error() -> Error { Error } // @ref localError
pub type ExternalError = std::io::Error; // @goto not_found=Error @not-ref localError

#[cfg(unix)]
macro_rules! report { () => { 1 } } // @def unixReport=report @coverage unixReport partial
#[cfg(not(unix))]
macro_rules! report { () => { 2 } } // @def otherReport=report @rename otherReport unsafe
pub fn selected() -> i32 { report!() }
