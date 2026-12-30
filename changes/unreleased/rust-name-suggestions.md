---
section: Fixed
---

Go-to-definition in Rust now suggests where names such as `server` and `Kind::Tar` in `#[case(server(1), Kind::Tar)]` are declared. These suggestions have low confidence and cannot make a rename safe.
