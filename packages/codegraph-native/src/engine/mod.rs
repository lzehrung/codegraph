//! The Rust engine: facts of each file, tables between files, one result per identifier, and answers read from them.
//!
//! The parts only depend downwards: `facts` knows one source text, `tables` knows facts, `resolve` sees its own facts
//! and a table reader, `update` makes one generation from another, `mentions` lists files for questions that start at a
//! declaration, `answers` reads results, and only `binding` knows Node. Every part may ask `rules` how languages differ. Nothing here changes once it is made.

// Unit tests cannot link the Node binding, the only caller of some of this.
#![cfg_attr(test, allow(dead_code, unused_imports))]

mod answers;
mod arena;
#[cfg(not(test))]
mod binding;
mod facts;
mod generation;
mod mentions;
mod name;
mod parallel;
mod resolve;
mod rules;
mod tables;
mod text;
mod update;
mod work;

#[cfg(test)]
mod tests;
