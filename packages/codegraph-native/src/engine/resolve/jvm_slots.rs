//! A Java or Kotlin declaration can implement several inherited contracts.
//! Cache the distinct signatures left at each class, not every override of them.
use super::collections::Collections;
use super::exposed::{Exposed, Link};
use super::inheritance::{Inheritance, Slots};
use super::jvm_members::Java;
use super::jvm_platform::{known_base, object_method, repository};
use super::*;
use crate::engine::facts::{name_in, of_values};

/// The methods still distinct after each class. For one lookup only: the two
/// names do not change, and only a class in the same package reuses a result.
#[derive(Default)]
pub(crate) struct Contracts(std::collections::HashMap<(ThingKey, Option<Name>, bool), (Vec<Found>, bool, bool)>);

impl Contracts {
    pub(crate) fn slots(
        &mut self,
        file: FileId,
        facts: &FileFacts,
        reader: Reader,
        path: TypePath,
        name: Name,
        new: Option<Name>,
    ) -> Slots {
        let resolver = Resolver::new(file, facts, reader);
        if facts.language == crate::engine::facts::Language::Kotlin {
            return self.kotlin_slots(&resolver, path, name, new);
        }
        self.collect(&Java(&resolver, Usage::Either), path, name, new, false)
    }

    pub(super) fn collect<'g>(
        &mut self,
        family: &(impl Inheritance<'g> + Collections<'g>),
        path: TypePath,
        name: Name,
        new: Option<Name>,
        kotlin: bool,
    ) -> Slots {
        let resolver = &**family;
        let file = resolver.file;
        let facts = resolver.facts;
        let mut slots = Slots::default();
        let Some(own) = resolver.type_at(file, path) else { return slots };
        let package = resolver.reader.package_of(file);
        let mut open = vec![(own, None)];
        let mut seen = HashSet::new();
        let mut methods = vec![];
        let mut outside = false;
        let mut taken = false;
        while let Some((ty, finish)) = open.pop() {
            let Some((key, _)) = ty.clone().unapplied().thing() else {
                let Ty::Outside(origin) = ty.unapplied() else {
                    outside = true;
                    continue;
                };
                let named =
                    |key| facts.names.iter().find_map(|(id, n)| (n == key).then(|| facts.text(id))).unwrap_or("");
                let lookup = |key| required(origin, key, named(key));
                outside |= !known_base(origin) || !kotlin && (lookup(name) || new.is_some_and(lookup));
                continue;
            };
            let cache = (key, package, kotlin);
            let Some((start, prior, prior_taken)) = finish else {
                if let Some((base, blocked, collision)) = self.0.get(&cache) {
                    methods.extend_from_slice(base);
                    outside |= *blocked;
                    taken |= *collision;
                    continue;
                }
                if !seen.insert(key) {
                    outside = true;
                    continue;
                }
                let bases = family.above(&ty);
                open.push((ty, Some((methods.len(), outside, taken))));
                outside = false;
                taken = false;
                open.extend(bases.into_iter().map(|ty| (ty, None)));
                continue;
            };
            seen.remove(&key);
            let found = family.declared(key, name, Meaning::VALUE);
            outside |= found.is_open;
            taken |= new.is_some_and(|n| !family.declared(key, n, Meaning::VALUE).found.is_empty());
            methods.extend(found.found.into_iter().filter(|m| {
                if kotlin {
                    return !is_type(m.kind) && !m.flags.has(Flags::PRIVATE | Flags::STATIC);
                }
                let inherited = !m.flags.has(Flags::INTERNAL) || package == resolver.reader.package_of(m.symbol.file);
                m.flags.has(Flags::CALLABLE)
                    || inherited && m.kind == DeclKind::Function && !m.flags.has(Flags::STATIC | Flags::PRIVATE)
            }));
            let mut index = start;
            while index < methods.len() {
                let one = methods[index];
                if taken || outside && (!kotlin || one.flags.has(Flags::OVERRIDABLE | Flags::OVERRIDES)) {
                    slots.outside.push(one.symbol)
                }
                let mut duplicate = false;
                for other in &methods[start..index] {
                    let component = !kotlin && (one.flags.has(Flags::CALLABLE) || other.flags.has(Flags::CALLABLE));
                    let same = if component {
                        let (accessor, method) =
                            if one.flags.has(Flags::CALLABLE) { (&one, other) } else { (other, &one) };
                        if resolver.reads_kotlin(accessor.symbol.file) {
                            // The accessor and property need different replacements.
                            None
                        } else {
                            resolver
                                .item_of(method.symbol)
                                .and_then(|item| Some(item.place.signature(item.signature?).max_args == Some(0)))
                        }
                    } else {
                        family.is_alike(Some(&ty), &one, other)
                    };
                    let pair = (one.symbol, other.symbol);
                    match same {
                        Some(true) => {
                            slots.tied.push(pair);
                            duplicate = true;
                            break;
                        }
                        None => slots.unknown.push(pair),
                        Some(false) => {}
                    }
                }
                if duplicate {
                    methods.swap_remove(index);
                } else {
                    if kotlin && one.flags.has(Flags::OVERRIDES) {
                        slots.outside.push(one.symbol);
                    }
                    index += 1;
                }
            }
            if !matches!(ty, Ty::Applied(..)) {
                self.0.insert(cache, (methods[start..].to_vec(), outside, taken));
            }
            outside |= prior;
            taken |= prior_taken;
        }
        slots
    }
}
pub(crate) fn inherited(file: FileId, facts: &FileFacts, reader: Reader, path: TypePath, name: Name) -> bool {
    let resolver = Resolver::new(file, facts, reader);
    let java = Java(&resolver, Usage::Either);
    resolver.type_key(file, path).is_some_and(|key| !java.hits(key, name, Meaning::VALUE).is_empty())
}
fn required(origin: Origin, name: Name, text: &str) -> bool {
    let Origin::Named(interface) = origin else { return true };
    if repository(origin) && crate::engine::facts::jvm::property(text, crate::engine::facts::jvm::QUERIES).is_some() {
        return true;
    }
    if interface == Name::new("TestCase") && text.starts_with("test") {
        return true;
    }
    let methods = [
        ("TestCase","suite run runBare runTest setUp tearDown getName setName countTestCases"),
        ("List","add addAll clear contains containsAll get indexOf isEmpty iterator lastIndexOf listIterator of copyOf remove removeAll replaceAll retainAll set size sort spliterator subList toArray stream parallelStream forEach removeIf reversed getFirst getLast addFirst addLast removeFirst removeLast"),
        ("Comparable", "compareTo"),
        ("Closeable", "close"),
        ("AutoCloseable", "close"),
        ("Flushable", "flush"),
        ("Runnable", "run"),
        ("Supplier", "get"),
        ("Iterator", "hasNext next remove forEachRemaining"),
        ("Iterable", "iterator spliterator forEach"),
    ];
    let inherited="save saveAll findAll findById existsById findAllById count delete deleteAll deleteById deleteAllById flush saveAndFlush saveAllAndFlush getReferenceById getOne getById";
    object_method(name)
        || repository(origin) && inherited.split_ascii_whitespace().any(|m| Name::new(m) == name)
        || methods.iter().any(|(ty, methods)| {
            Name::new(ty) == interface && methods.split_ascii_whitespace().any(|key| Name::new(key) == name)
        })
}

/// Include written arguments of containers, arrays and class literals, never a guess from an initializer.
fn types(ty: &Ty, add: &mut impl FnMut(ThingKey)) {
    match ty {
        Ty::Applied(base, args) => {
            types(base, add);
            for ty in args.iter() {
                types(ty, add);
            }
        }
        Ty::Sequence(of) | Ty::TypeName(of) => types(of, add),
        _ => {
            if let Some((key, Some(_))) = ty.thing() {
                add(key)
            }
        }
    }
}
impl Resolver<'_> {
    pub(crate) fn jvm_exposed(&self) -> Exposed {
        let facts = self.facts;
        let mut shown = Vec::new();
        let mut links = Vec::new();
        for (_, term) in facts.terms.iter() {
            let (Term::Call { callee, args } | Term::Construct(callee, args)) = *term else { continue };
            let Some(at) = name_in(facts, callee) else { continue };
            if !matches!(self.resolve(at), Resolution::External | Resolution::Unresolved(_) | Resolution::Ambiguous(_))
            {
                continue;
            }
            let receiver = match facts.uses[at].place {
                Place::Member(of) => of,
                _ => callee,
            };
            // The built-ins we recognize are the JDK's value and collection APIs,
            // not object serialization, beans or reflection.
            if let Ty::Outside(Origin::Named(n)) = self.eval_value(self.own(receiver)).unapplied() {
                if n != Name::new("Class") && !repository(Origin::Named(n)) {
                    continue;
                }
            }
            for arg in facts.list(args) {
                types(&self.eval(self.own(*arg)), &mut |ty| shown.push((ty, at)));
            }
        }
        for (id, decl) in facts.decls.iter() {
            let Some(owner) = self.type_key(self.file, of_values(decl.container)) else { continue };
            if decl.flags.has(Flags::MAPPED) && is_type(decl.kind) {
                let key = self.type_key(self.file, of_values(decl.path));
                if let Some(pair) = key.zip(facts.declaring_use(id)) {
                    shown.push(pair);
                }
            }
            if decl.flags.has(Flags::MEMBER) {
                let link = &mut |ty| links.push((Link::Holds, owner, ty));
                if let Typing::Written(term) = decl.typing {
                    types(&self.eval_value(self.own(term)), link);
                }
                if let Some(sig) = decl
                    .signature
                    .filter(|_| facts.text(decl.name).starts_with("get") || facts.text(decl.name).starts_with("is"))
                {
                    for &ty in facts.list(facts.signatures[sig].results) {
                        types(&self.eval_value(self.own(ty)), link);
                    }
                }
            }
        }
        for base in &facts.bases {
            if let Some(owner) = self.type_key(self.file, of_values(base.of)) {
                let above = self.eval_value(self.own(base.term));
                if matches!(above.clone().unapplied(), Ty::Outside(origin) if repository(origin)) {
                    if let Some(at) = name_in(facts, base.term) {
                        types(&above, &mut |ty| shown.push((ty, at)));
                    }
                }
                types(&above.unapplied(), &mut |ty| links.push((Link::Extends, owner, ty)));
            }
        }
        Exposed { shown: shown.into(), links: links.into() }
    }
}
