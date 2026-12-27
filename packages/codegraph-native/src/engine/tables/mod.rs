//! What files say to each other.
//!
//! A file contributes rows, each under a key. The tables are only an index over the rows of all files, and hold nothing
//! else about them. The single way to look something up is a [`Reader`], which notes every key before it looks, found
//! or not. So the keys a result depends on are complete without anyone having to register them, and an update that
//! compares rows compares everything that a result could have seen. Which names a module passes on from others takes a
//! walk through several files, and a reader notes the question with its answer ([`passed`]).

pub(crate) mod go_condition;
pub(crate) mod go_manifest;
mod index;
mod json;
mod key;
mod manifest;
mod node_manifest;
mod passed;
mod paths;
mod reader;
mod row;
mod store;

pub(crate) use index::{FileIndex, Moves};
pub(crate) use json::Json;
pub(crate) use key::{FileId, Key, KeyHash, Symbol, ThingKey, UnitId};
pub(crate) use manifest::{Manifest, ManifestName};
pub(crate) use node_manifest::{best_match, mapped_places, Condition, Config, Mappings, Package};
pub(crate) use passed::{Clause, End, Ends, Given, Modules, News, Passed, Passes, Rest, Stars};
pub(crate) use paths::{directory_of, join, PathKey, PathRules, DATA};
pub(crate) use reader::{Candidates, Found, FoundBase, Item, Reader, Reads, Standing, Written};
pub(crate) use row::{Contribution, ExportRow, Row, Told};
pub(crate) use store::{ChangedKeys, FileState, Tables};
