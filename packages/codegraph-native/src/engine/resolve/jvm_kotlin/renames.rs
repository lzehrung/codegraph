//! Compare declarations with the types supplied by the implementing class.
use super::*;
use crate::engine::resolve::inheritance::{Inheritance, Slots};

pub(crate) fn inherited(file: FileId, facts: &FileFacts, reader: Reader, path: TypePath, name: Name) -> bool {
    let resolver = Resolver::new(file, facts, reader);
    let family = Dispatch(&resolver, Usage::Call(None), file);
    let Some(key) = resolver.class_key(file, path) else { return true };
    family.hits(key, name, Meaning::VALUE).each.iter().any(|(_, member)| !member.flags.has(Flags::PRIVATE))
}
impl crate::engine::resolve::jvm_slots::Contracts {
    pub(in crate::engine::resolve) fn kotlin_slots(
        &mut self,
        resolver: &Resolver,
        path: TypePath,
        name: Name,
        new: Option<Name>,
    ) -> Slots {
        self.collect(&Dispatch(resolver, Usage::Call(None), resolver.file), path, name, new, true)
    }
}
