pub fn ping() -> i32 { 2 } // @def siblingPing=ping @coverage siblingPing complete

use std::io;
use crate::Error; // @goto localError=Error
pub fn make() -> Error { Error } // @ref localError
pub fn external() -> io::Error { // @not-ref localError
    io::Error::other("sample") // @goto not_found=Error @not-ref localError
}
