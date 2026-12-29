//! Compare declarations with the types supplied by the implementing class.
use super::*;
use crate::engine::facts::{name_in, of_values};
use crate::engine::resolve::exposed::{Exposed, Link};
use crate::engine::resolve::inheritance::{Inheritance, Slots};

pub(crate) fn inherited(file: FileId, facts: &FileFacts, reader: Reader, path: TypePath, name: Name) -> bool {
    let resolver = Resolver::new(file, facts, reader);
    let family = Dispatch(&resolver, Usage::Call(None), file);
    let Some(key) = resolver.type_key(file, path) else { return true };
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

fn types(ty: &Ty, add: &mut impl FnMut(ThingKey)) {
    match ty {
        Ty::Applied(base, args) => {
            types(base, add);
            for arg in args.iter() {
                types(arg, add);
            }
        }
        Ty::Pointer(inner) | Ty::Sequence(inner) | Ty::TypeName(inner) => types(inner, add),
        _ => {
            if let Some((key, Some(_))) = ty.thing() {
                add(key)
            }
        }
    }
}

impl Resolver<'_> {
    /// A library being handed an object does not imply that it reads field names.
    /// Only a serializer or a reflective lookup starts a path through properties.
    pub(crate) fn kotlin_exposed(&self) -> Exposed {
        let facts = self.facts;
        let mut shown = Vec::new();
        let mut links = Vec::new();
        let reveal = |mut term, at, shown: &mut Vec<_>| {
            while let Term::Name(id) = facts.terms[term] {
                let use_ = &facts.uses[id];
                let Place::Member(receiver) = use_.place else { break };
                if !matches!(facts.text(use_.name), "class" | "java" | "javaClass" | "kotlin") {
                    break;
                }
                term = receiver;
            }
            types(&self.eval_value(self.own(term)), &mut |ty| shown.push((ty, at)));
        };
        for (at, each) in facts.uses.iter() {
            let Place::Member(receiver) = each.place else { continue };
            if matches!(
                facts.text(each.name),
                "memberProperties"
                    | "declaredMemberProperties"
                    | "declaredFields"
                    | "getDeclaredFields"
                    | "getDeclaredField"
                    | "getField"
                    | "getFields"
                    | "members"
                    | "declaredMembers"
            ) {
                reveal(receiver, at, &mut shown);
            }
        }
        for (_, term) in facts.terms.iter() {
            let Term::Call { callee, args } = *term else { continue };
            let Some(at) = name_in(facts, callee) else { continue };
            if !matches!(
                facts.text(facts.uses[at].name),
                "toJson"
                    | "fromJson"
                    | "adapter"
                    | "writeValue"
                    | "writeValueAsString"
                    | "writeValueAsBytes"
                    | "readValue"
                    | "convertValue"
                    | "encodeToString"
                    | "decodeFromString"
                    | "encodeToJsonElement"
                    | "decodeFromJsonElement"
            ) || self.resolve(at).is_found()
            {
                continue;
            }
            for arg in facts.list(args) {
                reveal(*arg, at, &mut shown);
            }
            if let Term::Applied { args, .. } = facts.terms[callee] {
                for arg in facts.list(args) {
                    reveal(*arg, at, &mut shown);
                }
            }
        }
        for (id, decl) in facts.decls.iter() {
            if is_type(decl.kind) && decl.flags.has(Flags::MAPPED) {
                if let Some(pair) = self.type_key(self.file, of_values(decl.path)).zip(facts.declaring_use(id)) {
                    shown.push(pair);
                }
            }
            if decl.kind != DeclKind::Variable || !decl.flags.has(Flags::MEMBER) {
                continue;
            }
            let Some(owner) = self.type_key(self.file, of_values(decl.container)) else { continue };
            if let Typing::Written(term) | Typing::Value(term) = decl.typing {
                types(&self.eval_value(self.own(term)), &mut |ty| links.push((Link::Holds, owner, ty)));
            }
        }
        for base in &facts.bases {
            if let Some(owner) = self.type_key(self.file, of_values(base.of)) {
                types(&self.eval_value(self.own(base.term)).unapplied(), &mut |ty| {
                    links.push((Link::Extends, owner, ty))
                });
            }
        }
        Exposed { shown: shown.into(), links: links.into() }
    }
}
