//! Java types, in lookup order: local and enclosing scopes, single imports, the package,
//! then imports on demand. The opening of the file carries the package of a written type,
//! including a parameter or result read from another file.
use super::jvm_members::Java;
use super::jvm_platform::{platform_type, qualified_platform};
use super::*;
use crate::engine::facts::{jvm::package_path, path_of, ROOT_PATH};
use crate::engine::tables::Candidates;
pub(super) const MISSING: Resolution = Resolution::Unresolved(Reason::UnknownName);
pub(super) const OPEN: Resolution = Resolution::Unresolved(Reason::Unsupported);
pub(super) const MANY: Resolution = Resolution::Ambiguous(Reason::SeveralMembers);

impl<'g> Resolver<'g> {
    /// Apply access after selection: a hidden declaration is not evidence for a fallback.
    pub(crate) fn jvm_accessible(&self, found: Resolution) -> Resolution {
        let Resolution::Target(symbol) = found else { return found };
        if symbol.file == self.file {
            return found;
        }
        let Some(item) = self.item_of(symbol) else { return OPEN };
        // A record component is private storage, but its generated accessor is public.
        if item.flags.has(Flags::PRIVATE) && !item.flags.has(Flags::CALLABLE) {
            return OPEN;
        }
        if self.reader.language(symbol.file) == Some(crate::engine::facts::Language::Kotlin) {
            return found;
        }
        if item.flags.has(Flags::INTERNAL)
            && item.kind == DeclKind::Function
            && self.reader.package_of(symbol.file) != self.reader.package_of(self.file)
        {
            return OPEN;
        }
        if item.flags.has(Flags::INTERNAL) && !item.flags.has(Flags::MEMBER) {
            let package = self.facts.package.map_or(ROOT_PATH, |id| package_path(self.facts.text(id)));
            if item.container != package {
                return OPEN;
            }
        }
        found
    }
    /// A static import names its owner even if there are several overloads. A package
    /// wildcard brings in every file of that package, not just the first one used.
    pub(crate) fn jvm_import(&self, id: Option<ImportId>, from: &str) -> Lead<ImportTarget> {
        let missing = Lead::only(ImportTarget::Missing);
        let Some(import) = id.map(|id| &self.facts.imports[id]) else { return missing };
        let star = import.kind == ImportKind::Star;
        let path = if star || import.type_only {
            from
        } else {
            let Some((owner, _)) = from.rsplit_once('.') else { return missing };
            owner
        };
        if let Some((prefix, name)) = path.rsplit_once('.') {
            if let Resolution::Target(owner) = self.jvm_in(package_path(prefix), Name::new(name)) {
                return Lead::only(ImportTarget::File(owner.file));
            }
            if !star || !import.type_only {
                let mut owners = self.reader.qualified_module(Name::new(path));
                if let Some(file) = owners.next().filter(|_| owners.next().is_none()) {
                    return Lead::only(ImportTarget::File(file));
                }
            }
        }
        if star && import.type_only {
            return self.jvm_package_files(from).unwrap_or(missing);
        }
        missing
    }
    pub(super) fn jvm_package_files(&self, from: &str) -> Option<Lead<ImportTarget>> {
        let mut files = self.reader.in_package(self.unit, Name::new(from)).map(ImportTarget::File);
        let target = files.next()?;
        let others: Vec<_> = files.collect();
        Some(Lead { target, others: (!others.is_empty()).then(|| others.into()) })
    }
    fn jvm_in(&self, path: TypePath, name: Name) -> Resolution {
        self.jvm_type(ThingKey::new(self.unit, self.file, path), name, self.file)
    }
    pub(super) fn jvm_named(&self, key: ThingKey, meaning: Meaning, name: Name, from: FileId) -> Candidates {
        let own = || self.reader.members(key, meaning, name);
        let Some(marker) = self.rules.build_marker else { return own() };
        if self.reader.holder(key).1.is_some() || !self.reader.member_rivals(key, meaning, name) {
            return own();
        }
        let near = |file| self.reader.build_directories(file, marker).next();
        let mut dirs = self.reader.build_directories(from, marker).peekable();
        if dirs.peek().is_none() {
            let mut all = own();
            let outside = |hit: &Found| near(hit.symbol.file).is_none();
            if all.found.iter().any(outside) { all.found.retain(outside); }
            return all;
        }
        for dir in dirs {
            let mut hits = self.reader.members_at(key, meaning, name, Some(&format!("{dir}/")));
            hits.found.retain(|hit| near(hit.symbol.file) == Some(dir));
            if hits.is_open || !hits.found.is_empty() { return hits; }
        }
        own()
    }
    pub(super) fn jvm_type(&self, key: ThingKey, name: Name, from: FileId) -> Resolution {
        let hits = self.jvm_named(key, Meaning::TYPE, name, from);
        if hits.is_open || self.reader.has_unread_program(self.unit) {
            return OPEN;
        }
        self.thing(&hits.found, Reason::SeveralMembers).unwrap_or(MISSING)
    }
    fn jvm_package(&self, file: FileId, key: ThingKey, name: Name) -> Resolution {
        let in_package = |path| self.jvm_type(ThingKey::new(self.unit, file, package_path(path)), name, file);
        let mut explicit = None;
        for import in self.reader.imports(file).filter(|i| i.kind == ImportKind::Named(name)) {
            let Some((prefix, _)) = import.from.rsplit_once('.') else { continue };
            let mut found = in_package(prefix);
            if found == MISSING && platform_type(prefix, name) {
                found = Resolution::External;
            }
            if explicit.is_some_and(|other| other != found) {
                return MANY;
            }
            explicit = Some(found);
        }
        if let Some(single) = explicit {
            return if single == MISSING { OPEN } else { single };
        }
        let own = self.jvm_type(key, name, file);
        if own != MISSING {
            return own;
        }
        let mut brought = in_package("java.lang");
        let mut known = platform_type("java.lang", name);
        for import in self.reader.imports(file).filter(|i| i.kind == ImportKind::Star) {
            let other = in_package(&import.from);
            known |= platform_type(&import.from, name);
            if other == MISSING {
                continue;
            }
            if brought != MISSING && brought != other {
                return MANY;
            }
            brought = other;
        }
        if known && brought == MISSING {
            Resolution::External
        } else {
            brought
        }
    }
    pub(crate) fn reads_kotlin(&self, file: FileId) -> bool {
        file != self.file && self.reader.language(file) == Some(crate::engine::facts::Language::Kotlin)
    }
    pub(crate) fn jvm_free(&self, _: UseId, name: Name, usage: Usage) -> Resolution {
        if matches!(usage, Usage::Type | Usage::Construct(_) | Usage::Qualifier | Usage::Call(_)) {
            return MISSING;
        }
        Java(self, usage).imported(name)
    }
    pub(crate) fn jvm_member(&self, of: &Ty<'g>, name: Name, usage: Usage, file: FileId) -> Resolution {
        if self.reads_kotlin(file) {
            let declared = self.kotlin_member(of, name, usage, file);
            if declared == MISSING && usage == Usage::Type && platform_type("java.lang", name) {
                return Resolution::External;
            }
            return declared;
        }
        if matches!(usage, Usage::Qualifier | Usage::Call(_)) {
            return MISSING;
        }
        let ty = of.clone().value().unapplied();
        let Some((key, symbol)) = ty.thing() else { return OPEN };
        let typed = matches!(usage, Usage::Type | Usage::Construct(_) | Usage::ElementName);
        if symbol.is_none() {
            if usage == Usage::ElementName && file == self.file {
                let imported = Java(self, usage).imported(name);
                if imported != MISSING {
                    return imported;
                }
            }
            return if typed { self.jvm_package(file, key, name) } else { MISSING };
        }
        if !matches!(usage, Usage::Type | Usage::Construct(_)) {
            let value = Java(self, usage).named(key, name);
            if value != MISSING {
                return value;
            }
        }
        // A common type such as an annotation need not walk every base of
        // every class if no type of that name is nested anywhere in the unit.
        if typed && self.reader.has_nested_type(self.unit, name) {
            Java(self, Usage::Type).named(key, name)
        } else {
            MISSING
        }
    }
    /// A qualifier which names a type stops being a package. Only an entirely unbound
    /// prefix can continue the path of a package.
    pub(crate) fn jvm_qualified(&self, id: UseId, name: Name, of: TermId) -> Resolution {
        let each = &self.facts.uses[id];
        if let Term::WithTarget { value, target } = self.facts.terms[of] {
            return Java(self, Usage::Call(None)).reference(value, target, name);
        }
        // A key belongs to its annotation, never to another type with a field of that name.
        if each.usage == Usage::Read && each.place == Place::Key(of) {
            let ty = self.eval_value(self.own(of));
            return ty
                .thing()
                .map_or(Resolution::External, |(key, _)| Java(self, Usage::Call(Some(0))).named(key, name));
        }
        // A link starting with '#' names a member of the documented type, even before its body.
        if matches!(each.usage, Usage::Either | Usage::Call(_)) && matches!(self.facts.terms[of], Term::Unknown) {
            for (_, scope) in self.facts.scopes_from(each.scope) {
                let path = match scope.kind {
                    ScopeKind::Head => scope.decl.map(|decl| self.facts.decls[decl].path),
                    ScopeKind::Type => Some(scope.container),
                    _ => continue,
                };
                let Some(path) = path else { return OPEN };
                return self.class_key(self.file, path).map_or(OPEN, |key| Java(self, each.usage).named(key, name));
            }
            return OPEN;
        }
        if matches!(each.place, Place::KeyOrName(_)) {
            let selector = self.eval_value(self.own(of));
            return match selector {
                Ty::Named { key, kind: DeclKind::Enum, .. } => Java(self, Usage::Read).named(key, name),
                Ty::Outside(Origin::Named(_)) => self.bare(id, name),
                _ => OPEN,
            };
        }
        if self.facts.uses[id].usage == Usage::Qualifier {
            return OPEN;
        }
        let mut path = Vec::new();
        let mut term = of;
        loop {
            match self.facts.terms[term] {
                Term::Space(space) => {
                    if self.facts.uses[id].usage == Usage::Either {
                        let key = ThingKey::new(self.unit, self.file, space);
                        let import = Java(self, Usage::Either);
                        let mut other = import.named(key, name);
                        if other == MISSING {
                            other = import.named(key.of_name(), name);
                        }
                        if other != MISSING {
                            return other;
                        }
                    }
                    return self.jvm_in(space, name);
                }
                Term::Name(before) => {
                    let prefix = &self.facts.uses[before];
                    if prefix.usage == Usage::Qualifier {
                        path.push(self.name_of(before));
                        if let Place::Key(parent) = prefix.place {
                            if !matches!(self.facts.terms[parent], Term::Unknown) {
                                term = parent;
                                continue;
                            }
                        }
                        let mut parts = path.into_iter().rev();
                        let first = parts.next().unwrap();
                        let package = self.facts.package.map_or(ROOT_PATH, |id| package_path(self.facts.text(id)));
                        let key = ThingKey::new(self.unit, self.file, package);
                        let from = match self.jvm_package(self.file, key, first) {
                            MISSING => path_of(ROOT_PATH, first),
                            Resolution::Target(symbol) => {
                                let Some(item) = self.item_of(symbol) else { return OPEN };
                                let nested = parts.fold(item.path, path_of);
                                return self.nested_key(item, nested).map_or(OPEN, |key| self.jvm_type(key, name, self.file));
                            }
                            _ => return OPEN,
                        };
                        return self.jvm_in(parts.fold(from, path_of), name);
                    }
                    let found = self.resolve(before);
                    if found != MISSING {
                        if !path.is_empty() || !found.is_found() {
                            return OPEN;
                        }
                        break;
                    }
                    path.push(self.name_of(before));
                    match self.facts.uses[before].place {
                        Place::Key(parent) | Place::Member(parent) => term = parent,
                        Place::Bare => {
                            let space = path.into_iter().rev().fold(ROOT_PATH, path_of);
                            let target = self.jvm_in(space, name);
                            if target == MISSING && qualified_platform(space, name) {
                                return Resolution::External;
                            }
                            return target;
                        }
                        _ => return OPEN,
                    }
                }
                _ => break,
            }
        }
        let of = self.eval(self.own(of));
        self.jvm_member(&self.seen_from(each.scope, of), name, each.usage, self.file)
    }
}
