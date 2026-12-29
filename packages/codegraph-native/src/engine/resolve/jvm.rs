//! Java types, in lookup order: local and enclosing scopes, single imports, the package,
//! then imports on demand. Import paths are absolute. A single import from a package that
//! nobody can read still hides a type of the same name in the current package.
use super::*;
use crate::engine::facts::{jvm::package_path, path_of, ROOT_PATH};

const MISSING: Resolution = Resolution::Unresolved(Reason::UnknownName);
const OPEN: Resolution = Resolution::Unresolved(Reason::Unsupported);
const MANY: Resolution = Resolution::Ambiguous(Reason::SeveralMembers);

impl Resolver<'_> {
    fn jvm_in(&self, path: TypePath, name: Name) -> Resolution {
        let key = ThingKey::new(self.unit, self.file, path);
        let hits = self.reader.members(key, Meaning::TYPE, name);
        if hits.is_open {
            return OPEN;
        }
        self.thing(&hits.found, Reason::SeveralMembers).unwrap_or(MISSING)
    }

    /// Look at a package only under the key of the name sought. No file enumerates the package.
    pub(crate) fn jvm_free(&self, _: UseId, name: Name, usage: Usage) -> Resolution {
        if !matches!(usage, Usage::Type | Usage::ElementName) {
            return MISSING;
        }
        let mut explicit = None;
        for (_, import) in self.facts.imports.iter() {
            let ImportKind::Named(id) = import.kind else { continue };
            if self.facts.name(id) != name {
                continue;
            }
            let prefix = import.from.rsplit_once('.').map_or("", |(before, _)| before);
            let found = self.jvm_in(package_path(prefix), name);
            if explicit.is_some_and(|previous| previous != found) {
                return MANY;
            }
            explicit = Some(found);
        }
        if let Some(single) = explicit {
            return if single == MISSING { OPEN } else { single };
        }
        let package = self.facts.package.map_or(ROOT_PATH, |id| package_path(self.facts.text(id)));
        let own = self.jvm_in(package, name);
        if own != MISSING {
            return own;
        }
        let mut brought = self.jvm_in(package_path("java.lang"), name);
        for (_, import) in self.facts.imports.iter().filter(|(_, import)| import.kind == ImportKind::Star) {
            let other = self.jvm_in(package_path(&import.from), name);
            if other == MISSING {
                continue;
            }
            if brought != MISSING && brought != other {
                return MANY;
            }
            brought = other;
        }
        brought
    }

    /// A field in a class in between blocks a captured local of the name. Even when its
    /// declaration is known, a member use is left open until member selection is available.
    pub(crate) fn jvm_member(&self, of: &Ty, name: Name, usage: Usage) -> Resolution {
        let Ty::TypeName(ty) = of else { return OPEN };
        let Some((key, _)) = ty.as_ref().clone().unapplied().thing() else { return OPEN };
        if usage == Usage::Qualifier {
            return MISSING;
        }
        if matches!(usage, Usage::Call(_)) {
            return OPEN;
        }
        let mut seen = HashSet::new();
        self.jvm_nested(key, name, usage, &mut seen)
    }

    fn jvm_nested(&self, key: ThingKey, name: Name, usage: Usage, seen: &mut HashSet<ThingKey>) -> Resolution {
        if !seen.insert(key) {
            return MISSING;
        }
        if usage != Usage::Type {
            let values = self.reader.members(key, Meaning::VALUE, name);
            if values.found.iter().any(|each| each.kind != DeclKind::Function) {
                return OPEN;
            }
        }
        if matches!(usage, Usage::Type | Usage::ElementName) {
            let types = self.reader.members(key, Meaning::TYPE, name);
            if types.is_open {
                return OPEN;
            }
            if let Some(found) = self.thing(&types.found, Reason::SeveralMembers) {
                return found;
            }
        }
        let mut above = MISSING;
        for base in self.bases(key) {
            let Some((parent, _)) = self.eval_value(base.written).unapplied().thing() else { continue };
            let inherited = self.bounded(OPEN, || self.jvm_nested(parent, name, usage, seen));
            if inherited == MISSING {
                continue;
            }
            if above != MISSING && above != inherited {
                return MANY;
            }
            above = inherited;
        }
        above
    }

    /// A qualifier which names a type stops being a package. Only an entirely unbound
    /// prefix can continue the path of a package.
    pub(crate) fn jvm_qualified(&self, id: UseId, name: Name, of: TermId) -> Resolution {
        if self.facts.uses[id].usage == Usage::Qualifier {
            return OPEN;
        }
        let mut path = Vec::new();
        let mut term = of;
        loop {
            match self.facts.terms[term] {
                Term::Space(space) => return self.jvm_in(space, name),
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
                        let from = match self.jvm_free(before, first, Usage::Type) {
                            MISSING => path_of(ROOT_PATH, first),
                            Resolution::Target(symbol) => {
                                let Some(item) = self.item_of(symbol) else { return OPEN };
                                item.path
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
                        Place::Key(parent) => term = parent,
                        Place::Bare => {
                            let space = path.into_iter().rev().fold(ROOT_PATH, path_of);
                            return self.jvm_in(space, name);
                        }
                        _ => return OPEN,
                    }
                }
                Term::Applied { .. } => break,
                _ => return OPEN,
            }
        }
        let of = self.eval(self.own(of));
        self.jvm_member(&of, name, self.facts.uses[id].usage)
    }
}
