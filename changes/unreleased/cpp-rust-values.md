---
section: Internal
---

The Rust rules for C and C++ now follow values: what a function returns, what `std::vector`, `std::unique_ptr` and other standard types hold, which overload a call runs, and what a C++20 module exports. They also keep C tags apart from variables and members, read older C forms, and find includes through `resolutionHints`. The checker that compares these answers with Clang no longer counts a name as wrong if only a macro declares it.
