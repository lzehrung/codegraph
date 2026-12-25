//! The Rust engine: facts of each file, tables between files, one result per identifier, and answers read from them.
//!
//! The parts only depend downwards: `facts` knows one source text, `tables` knows facts, `resolve` sees its own facts
//! and a table reader, `project` keeps generations, `answers` reads results, and only `binding` knows Node.

// Unit tests cannot link the Node binding, the only caller of some of this.
#![cfg_attr(test, allow(dead_code, unused_imports))]

mod answers;
mod arena;
#[cfg(not(test))]
mod binding;
mod facts;
mod generation;
mod name;
mod parallel;
mod project;
mod resolve;
mod tables;
mod text;

#[cfg(test)]
mod tests;
