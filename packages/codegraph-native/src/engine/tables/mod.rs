//! What files say to each other.
//!
//! A file contributes rows, each under a key. The tables are only an index over the rows of all files, and hold nothing
//! else about them. The single way to look something up is a [`Reader`], which notes every key before it looks, found
//! or not. So the keys a result depends on are complete without anyone having to register them, and an update that
//! compares rows compares everything that a result could have seen.

mod condition;
mod json;
mod key;
mod manifest;
mod node_manifest;
mod paths;
mod reader;
mod row;
mod store;

pub(crate) use condition::{are_opposite, conditions_of, Builds};
pub(crate) use key::{FileId, Key, KeyHash, Symbol, TypeKey, UnitId};
pub(crate) use manifest::{GoModule, Manifest};
pub(crate) use json::Json;
pub(crate) use node_manifest::{best_match, mapped_places, Condition, Config, Mappings, Package};
pub(crate) use paths::{directory_of, join, PathKey, PathRules};
pub(crate) use reader::{Candidates, Found, FoundBase, Item, Reader, Written};
pub(crate) use row::{Contribution, ExportRow, ImportRow, Row};
pub(crate) use store::{ChangedKeys, FileState, Tables};
