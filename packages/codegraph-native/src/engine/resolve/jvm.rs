//! Java types, in lookup order: local and enclosing scopes, single imports, the package,
//! then imports on demand. The opening of the file carries the package of a written type,
//! including a parameter or result read from another file.
use super::jvm_members::Java;
use super::jvm_platform::{platform_type, qualified_platform};
use super::search::{Ask, Said};
use super::*;
use crate::engine::facts::{jvm::package_path, of_name, path_of, Family, ImportShape, Language, ROOT_PATH};
use crate::engine::tables::Candidates;
pub(super) const MISSING: Resolution = Resolution::Unresolved(Reason::UnknownName);
pub(super) const OPEN: Resolution = Resolution::Unresolved(Reason::Unsupported);
/// An import leads to nothing here, so a package has what it names.
pub(super) const UNREAD: Resolution = Resolution::Unresolved(Reason::MissingModule);
/// Nothing known has the name, but something here can have it that nobody has read.
pub(super) const HIDDEN: Resolution = Resolution::Unresolved(Reason::MayBeHidden);
pub(super) const MANY: Resolution = Resolution::Ambiguous(Reason::SeveralMembers);

impl<'g> Resolver<'g> {
    /// Keep the name on the import and the names read through it together. A
    /// member nearer than the import may have won, so check the selected target.
    pub(crate) fn jvm_selection(&self, id: UseId, found: Resolution) -> Resolution {
        let found = self.jvm_accessible(found);
        let each = &self.facts.uses[id];
        if !matches!(each.place, Place::Key(_) | Place::Bare)
            || !found.is_found()
            || self.facts.imports.as_slice().is_empty()
        {
            return found;
        }
        let explicit = self.memory.jvm.explicit.get_or_init(|| {
            self.facts
                .imports
                .iter()
                .filter_map(|(import, item)| {
                    let ImportKind::Named(name) = item.kind else { return None };
                    let word = self.facts.uses_at(item.imported_span?.start).next()?;
                    Some((self.facts.name(name), (import, word)))
                })
                .collect()
        });
        if let Some(&(import, word)) = explicit.get(&self.facts.name(each.name)) {
            if id == word || each.place == Place::Bare && self.resolve(word) == found {
                self.imports.borrow_mut().push((id, import));
            }
        }
        found
    }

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
        if self.reader.language(symbol.file) == Some(Language::Kotlin) {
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
            if let Resolution::Target(owner) = self.jvm_in(self.jvm_path(prefix), Name::new(name)) {
                return Lead::only(ImportTarget::File(owner.file));
            }
            if !star || !import.type_only {
                let mut owners = self.reader.qualified_module(Family::Jvm, Name::new(path));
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
        Some(Lead { others: (!others.is_empty()).then(|| others.into()), ..Lead::only(target) })
    }
    /// What the path in an import leads to. The types inside an enum stand behind its name, which no spelling shows.
    pub(super) fn jvm_path(&self, path: &str) -> TypePath {
        path.split('.').fold(ROOT_PATH, |space, part| {
            let (name, is_type) = (Name::new(part), part.starts_with(char::is_uppercase));
            let found = if is_type { self.jvm_in(space, name) } else { MISSING };
            let is_enum = self.item_behind(found).is_some_and(|item| item.kind == DeclKind::Enum);
            let path = path_of(space, name);
            if is_enum { of_name(path) } else { path }
        })
    }
    fn jvm_in(&self, path: TypePath, name: Name) -> Resolution {
        self.jvm_inside(ThingKey::new(self.unit, self.file, path), name)
    }
    /// The type of this name in a package or in another type, as this file sees it.
    pub(super) fn jvm_inside(&self, key: ThingKey, name: Name) -> Resolution {
        self.answer(self.jvm_type(key, name, self.file), MISSING)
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
    fn jvm_type(&self, key: ThingKey, name: Name, from: FileId) -> Said {
        self.said(&self.jvm_named(key, Meaning::TYPE, name, from))
    }
    /// What a file calls a type: what a single import gives, then its own package, then `java.lang` and every `import *`.
    fn jvm_package(&self, file: FileId, key: ThingKey, name: Name) -> Said {
        let inside = |path: &str| self.jvm_type(ThingKey::new(self.unit, file, self.jvm_path(path)), name, file);
        let imports = |kind| self.reader.imports(file).filter(move |import| import.kind == kind);
        let single = |import: &ImportShape| {
            let (prefix, _) = import.from.rsplit_once('.')?;
            Some(match inside(prefix) {
                Said::No => self.jvm_absent(&import.from),
                said => said,
            })
        };
        let every = |path: &str| match inside(path) {
            Said::No if platform_type(path, name) => Said::Given,
            said => said,
        };
        let stars = || imports(ImportKind::Star).map(|import| every(&import.from));
        self.nearest((0..3).map(|place| match place {
            0 => self.equals(imports(ImportKind::Named(name)).filter_map(single)),
            1 => match self.jvm_type(key, name, file) {
                Said::No if self.jvm_unread(|file, _| Name::new(file) == name) => Said::Unread(Reason::IncompleteUnit),
                said => said,
            },
            _ => self.equals(std::iter::once_with(|| every("java.lang")).chain(stars())),
        }))
    }
    /// What an import means that leads to nothing here: something of a package that is not ours, or what nobody has read.
    pub(super) fn jvm_absent(&self, path: &str) -> Said {
        let is_type = |word: &str| word.starts_with(char::is_uppercase);
        let mut package = path.rsplit_once('.').map_or("", |(package, _)| package);
        while let Some((around, _)) = package.rsplit_once('.').filter(|(_, last)| is_type(last)) {
            package = around;
        }
        let is_ours = || self.reader.in_package(self.unit, Name::new(package)).next().is_some();
        let is_platform = || matches!(path.split('.').next(), Some("java" | "javax" | "kotlin"));
        // A type that other packages see has the name of its file in Java. A file of Kotlin can declare anything.
        let can_have = |file: &str, language| language == Language::Kotlin || path.split('.').any(|word| word == file);
        if is_ours() || !is_platform() && self.jvm_unread(can_have) {
            Said::Unread(Reason::MissingModule)
        } else {
            Said::Given
        }
    }
    /// Whether nobody could read one of these files. Each is asked for by its name without directory and extension.
    fn jvm_unread(&self, is_it: impl Fn(&str, Language) -> bool) -> bool {
        let name = |path: &'g str| path.rsplit('/').next()?.split('.').next();
        self.reader.unread(self.unit).any(|(path, language)| name(path).is_some_and(|file| is_it(file, language)))
    }
    /// Whether nobody understood what a type extends. One from a package is known to stand there.
    pub(super) fn is_lost(&self, base: Written<'g>) -> bool {
        match base.term() {
            Term::Unknown => true,
            Term::Cast(of) | Term::Applied { base: of, .. } => self.is_lost(base.at(of)),
            Term::Name(id) => {
                self.meaning(base, id) == OPEN && base.name(id).of.is_none_or(|of| self.is_lost(base.at(of)))
            }
            _ => false,
        }
    }
    pub(crate) fn reads_kotlin(&self, file: FileId) -> bool {
        file != self.file && self.reader.language(file) == Some(Language::Kotlin)
    }
    /// What a type, a value or the file around a name has under it.
    pub(crate) fn jvm_has(&self, ask: &Ask, of: &Ty<'g>) -> Said {
        let Ask { file, id, name, usage, .. } = *ask;
        if self.reads_kotlin(file) {
            let declared = self.kotlin_member(of, name, usage, file);
            let is_platform = declared == MISSING && usage == Usage::Type && platform_type("java.lang", name);
            return if is_platform { Said::Given } else { declared.into() };
        }
        let ty = of.clone().value().unapplied();
        match (usage, id) {
            (Usage::Qualifier, _) | (Usage::Call(_), None) => return Said::No,
            (Usage::Call(_), Some(id)) => return Java(self, usage).called(id, name, &ty),
            _ => {}
        }
        let is_type = matches!(usage, Usage::Type | Usage::Construct(_));
        let is_typed = is_type || usage == Usage::ElementName;
        match ty.thing() {
            // The words before the dot can spell a package.
            None => match id.map(|id| (id, self.facts.uses[id].place)) {
                Some((id, Place::Member(of))) if is_typed => self.jvm_qualified(id, name, of).into(),
                _ => Said::Unread(Reason::Unsupported),
            },
            // `other.Base` with its whole package, which no import in that file changes.
            Some((key, None)) if is_typed && matches!(of, Ty::Inline(..)) => {
                let is_there = |path| ThingKey::new(self.unit, file, path) == key;
                match self.jvm_type(key, name, file) {
                    Said::No if super::jvm_platform::package_of(name).is_some_and(is_there) => Said::Given,
                    Said::No => Said::Missed(Reason::UnknownName),
                    said => said,
                }
            }
            Some((_, None)) if !is_typed => Said::No,
            // In front of a dot, a value comes before a type of the same name.
            Some((key, None)) => self.nearest((0..2).map(|place| match place {
                0 if is_type || file != self.file => Said::No,
                0 => Java(self, usage).brought(name),
                _ => self.jvm_package(file, key, name),
            })),
            Some((key, Some(class))) => self.nearest((0..2).map(|place| match place {
                0 if is_type => Said::No,
                0 => Java(self, usage).field(ask, key, class),
                // A common type such as an annotation need not walk every base of
                // every class if no type of that name is nested anywhere in the unit.
                _ if is_typed && self.reader.has_nested_type(self.unit, name) => {
                    Java(self, Usage::Type).said_by(&Java(self, Usage::Type).members(key, name))
                }
                _ => Said::No,
            })),
        }
    }
    /// What a name can mean that nothing around it has: what a static import brings, or in Kotlin what the language has.
    pub(crate) fn jvm_beyond(&self, ask: &Ask) -> Said {
        match (ask.id, ask.usage) {
            // A value of a Kotlin file can stand for something in a Java file.
            (None, usage) if self.reads_kotlin(ask.file) => self.kotlin_free(ask.name, usage),
            (Some(id), Usage::Call(_)) => Java(self, ask.usage).called_by_import(id, ask.name),
            // The file has already said what stands before a dot, and a static import gives no type.
            (None, _) | (_, Usage::Type | Usage::Construct(_) | Usage::Qualifier | Usage::ElementName) => Said::No,
            _ => Java(self, ask.usage).brought(ask.name),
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
                // A label of an enum that nobody has read, or a constant of ours for a number.
                _ => match self.bare(id, name) {
                    found if found.is_found() => self.unless_hidden(found),
                    _ => OPEN,
                },
            };
        }
        if self.facts.uses[id].usage == Usage::Qualifier {
            return OPEN;
        }
        // An import and a link can name a member or a type inside, also of an enum.
        let either = |key: ThingKey| {
            let mut both = [key, key.of_name()].into_iter().map(|key| Java(self, Usage::Either).named(key, name));
            both.find(|found| each.usage == Usage::Either && *found != MISSING)
        };
        let mut path = Vec::new();
        let mut term = of;
        loop {
            match self.facts.terms[term] {
                Term::Cast(space) if matches!(self.facts.terms[space], Term::Space(_)) => term = space,
                Term::Space(root) => {
                    let space = path.into_iter().rev().fold(root, path_of);
                    let found = either(ThingKey::new(self.unit, self.file, space));
                    let found = found.unwrap_or_else(|| self.jvm_in(space, name));
                    let is_outside = found == MISSING && qualified_platform(space, name);
                    return if is_outside { Resolution::External } else { found };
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
                            Said::No => path_of(ROOT_PATH, first),
                            Said::Here(Resolution::Target(symbol)) => {
                                let Some(item) = self.item_of(symbol) else { return OPEN };
                                let nested = parts.fold(item.path, path_of);
                                return self.nested_key(item, nested).map_or(OPEN, |key| self.jvm_inside(key, name));
                            }
                            _ => return OPEN,
                        };
                        return self.jvm_in(parts.fold(from, path_of), name);
                    }
                    let found = self.resolve(before);
                    // A type inside one from a package stands there as well.
                    if matches!(found, Resolution::External | UNREAD) {
                        return found;
                    }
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
        let of = self.seen_from(each.scope, self.eval(self.own(of)));
        if each.usage == Usage::Either && matches!(each.place, Place::Key(_)) {
            let Some((key, _)) = of.value().unapplied().thing() else { return OPEN };
            let found = Java(self, Usage::Either).static_import(key, name);
            return if found == MISSING { self.jvm_inside(key, name) } else { found };
        }
        let found = self.member(&of, name, each.usage, self.file);
        let nested = |key| either(key).unwrap_or_else(|| self.jvm_inside(key, name));
        let inside = of.value().unapplied().thing().filter(|_| found.is_missing() && each.usage == Usage::Either);
        inside.map_or(found, |(key, _)| nested(key))
    }
}
