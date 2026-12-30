---
section: Fixed
---

Go-to-definition in Rust now suggests where names such as `server` and `Kind::Tar` in `#[case(server(1), Kind::Tar)]` or `Csv::new()` in a macro body are declared. For `Self::Ok` in an implementation of a trait from another crate, it can suggest `type Ok = ...` in that implementation. These suggestions have low confidence and cannot make a rename safe.
