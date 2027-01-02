//! What a name of PHP leads to. The file says the full name of each, so only its declaration is left to find.
//!
//! | The full name has | It means |
//! |---|---|
//! | one declaration in the project | that one, if an autoloader or the file itself gets there |
//! | one that only some way through the code makes | that one, and nobody knows whether it is there |
//! | several | the one of a file that is required here, or the one that the nearest `composer.json` leads to, or nobody knows |
//! | one beside the class with the name of the file, and no file of its own | that one, as soon as something has loaded the file |
//! | none | something of a library or of the language, or a mistake: nobody here can tell |
//!
//! A function or a constant that a namespace does not have is the one without a namespace.

use std::collections::HashMap;

use super::*;
use crate::engine::facts::flags::php as marks;
use crate::engine::facts::php::Room;
use crate::engine::tables::php_composer::Loads;
use crate::engine::tables::{directory_of, join, Manifest, Standing};

const MANIFEST: &str = "composer.json";

/// What is kept while one file is resolved.
#[derive(Default)]
pub(crate) struct Memory {
    /// By the name in a namespace, the one without.
    global: OnceCell<HashedMap<Name, Name>>,
    /// What a class has under a name for the code of a class.
    pub(super) members: RefCell<HashMap<(ThingKey, Name, Option<ThingKey>, bool), Said>>,
    /// The full names of types as the file writes them.
    spelled: OnceCell<HashedMap<Name, Box<str>>>,
    /// The files that this one reads itself.
    included: OnceCell<HashSet<FileId>>,
}

impl<'g> Resolver<'g> {
    /// A name that stands alone.
    pub(crate) fn php_named(&self, ask: &Ask) -> Said {
        let text = ask.id.map(|id| self.facts.text(self.facts.uses[id].name));
        if text.is_some_and(|text| text.starts_with('$')) {
            return Said::Missed(Reason::UnknownName);
        }
        if let Some(id) = ask.id.filter(|_| text.is_some_and(|text| text.eq_ignore_ascii_case("parent"))) {
            return self.php_parent(id);
        }
        let own = self.php_declared(ask.file, ask.name);
        if own != Said::No {
            return own;
        }
        // A word that nobody understood can be the declaration.
        let word = text.map(|text| Name::new(&text.to_ascii_lowercase()));
        if word.is_some_and(|word| self.reader.names(self.unit, Meaning::VALUE, word).is_open) {
            return Said::Unread(Reason::Unsupported);
        }
        let global = self.memory.php.global.get_or_init(|| {
            let pair = |(one, other): &(_, _)| (self.facts.name(*one), self.facts.name(*other));
            self.facts.use_names.iter().map(pair).collect()
        });
        match global.get(&ask.name).filter(|_| ask.file == self.file).map(|name| self.php_declared(ask.file, *name)) {
            None | Some(Said::No) => Said::Missed(Reason::UnknownName),
            Some(Said::Here(found)) if self.reader.is_damaged(self.unit) => Said::Perhaps(found),
            Some(said) => said,
        }
    }

    /// The class that the one around a use extends.
    fn php_parent(&self, id: UseId) -> Said {
        let around = self.facts.scopes_from(self.facts.uses[id].scope);
        let class = around.into_iter().find(|(_, scope)| scope.kind == ScopeKind::Type).map(|(_, scope)| scope.container);
        let base = self.facts.bases.iter().find(|base| Some(base.of) == class && base.kind == BaseKind::Extends);
        match base.map(|base| self.facts.terms[base.term]) {
            Some(Term::Name(base)) => match self.resolve(base) {
                Resolution::Unresolved(why) => Said::Missed(why),
                found => Said::Here(found),
            },
            _ => Said::Missed(Reason::UnknownName),
        }
    }

    /// What an import clause takes, or the name that it gives it here.
    pub(crate) fn php_imported(&self, at: Written<'g>, import: ImportId) -> Resolution {
        let (_, ImportKind::Named(name), _) = at.import(import) else { return Resolution::Unresolved(Reason::MissingModule) };
        let said = match self.php_declared(at.file(), name) {
            Said::No => Said::Missed(Reason::UnknownName),
            said => said,
        };
        self.answer(said, self.rules.undeclared.alone)
    }

    /// The declaration of a full name, for code in a file.
    fn php_declared(&self, from: FileId, name: Name) -> Said {
        let mut known = self.reader.names(self.unit, Meaning::VALUE, name).found;
        if known.is_empty() {
            return Said::No;
        }
        let mut is_sure = true;
        known.retain(|each| {
            let loads = if super::is_type(each.kind) { self.php_loads(from, each, name) } else { Loads::Yes };
            is_sure &= loads != Loads::Perhaps;
            loads != Loads::No
        });
        match known[..] {
            [] => self.php_beside(from, name),
            [only] if is_sure && (!marks::chosen(only.flags) || marks::is_spare(only.flags)) => Said::Here(self.found(&only)),
            [only] => Said::Perhaps(self.found(&only)),
            _ if let Some(near) = self.php_nearest(from, &known, name) => Said::Here(self.found(near)),
            _ => Said::Here(self.at_most(known.iter().map(|each| each.symbol), Reason::SeveralMembers)),
        }
    }

    /// A class beside the one that has the name of their file. The autoloader never looks for it there, but it is there as soon
    /// as something has loaded the file. If a file stands where the autoloader looks, PHP reads that one.
    fn php_beside(&self, from: FileId, name: Name) -> Said {
        let unread = Said::Unread(Reason::MissingModule);
        let spelled = self.memory.php.spelled.get_or_init(|| {
            let types = self.facts.imports.iter().filter(|(_, import)| !import.by_require());
            types.map(|(_, import)| (Name::new(&Room::Type.full(&import.from)), import.from.clone())).collect()
        });
        let Some(full) = spelled.get(&name).filter(|_| from == self.file) else { return unread };
        let known = self.reader.names(self.unit, Meaning::VALUE, name).found;
        let files = known.iter().map(|each| each.symbol.file).chain([from]);
        let manifests = files.flat_map(|file| self.reader.build_manifests(file, MANIFEST));
        let places = manifests.flat_map(|(_, manifest)| match manifest {
            Manifest::Composer(composer) => composer.short_places(full).collect(),
            _ => Vec::new(),
        });
        let places: Vec<_> = places.collect();
        if places.iter().any(|place| self.reader.standing(place).is_some()) {
            return unread;
        }
        let comes_along = |each: &&Found| {
            let folder = directory_of(self.reader.path_of(each.symbol.file));
            marks::is_beside(each.flags) && places.iter().any(|place| directory_of(place) == folder)
        };
        let led: Vec<_> = known.iter().filter(comes_along).collect();
        self.sought.borrow_mut().extend(places.iter().map(|place| (place.as_str().into(), "".into(), 0)));
        match led[..] {
            [] => unread,
            [only] if known.len() == 1 && !marks::chosen(only.flags) => Said::Here(self.found(only)),
            [only] => Said::Perhaps(self.found(only)),
            _ if self.reader.is_trusting => {
                let first = led.iter().min_by_key(|each| self.reader.path_of(each.symbol.file));
                first.map_or(unread, |first| Said::Here(self.found(first)))
            }
            _ => Said::Here(self.at_most(known.iter().map(|each| each.symbol), Reason::SeveralMembers)),
        }
    }

    /// Which of several declarations the code of a file gets. PHP could not load two of them in one run.
    fn php_nearest<'f>(&self, from: FileId, known: &'f [Found], name: Name) -> Option<&'f Found> {
        fn only<'f>(mut each: impl Iterator<Item = &'f Found>) -> Option<&'f Found> {
            each.next().filter(|_| each.next().is_none())
        }
        let is_read = |each: &&Found| {
            let file = each.symbol.file;
            (file == from || from == self.file && self.php_included().contains(&file)) && !marks::chosen(each.flags)
        };
        let mut manifests = self.reader.build_manifests(from, MANIFEST);
        only(known.iter().filter(is_read)).or_else(|| {
            let of_manifest = |(_, manifest): (_, &Manifest)| {
                let Manifest::Composer(composer) = manifest else { return None };
                let path = |each: &Found| self.reader.path_of(each.symbol.file);
                let mut led = known.iter().filter(|each| {
                    is_type(each.kind) && composer.loads(path(each), name, marks::named(each.flags)) == Loads::Yes
                });
                let first = led.next()?;
                Some(led.next().is_none().then_some(first))
            };
            manifests.find_map(of_manifest).flatten().filter(|near| !marks::chosen(near.flags))
        })
    }

    /// Whether the code of a file gets a class from the file that declares it. The manifests above either of them can say
    /// so. Without any manifest above the class, nobody says that it does not.
    fn php_loads(&self, from: FileId, class: &Found, name: Name) -> Loads {
        let file = class.symbol.file;
        if file == from || from == self.file && self.php_included().contains(&file) {
            return Loads::Yes;
        }
        let (path, is_named) = (self.reader.path_of(file), marks::named(class.flags));
        let loads = |above: FileId| {
            let each = self.reader.build_manifests(above, MANIFEST).map(|(_, manifest)| match manifest {
                Manifest::Composer(composer) => composer.loads(path, name, is_named),
                _ => Loads::Perhaps,
            });
            each.max()
        };
        match loads(file) {
            None | Some(Loads::Yes) => Loads::Yes,
            Some(own) => loads(from).map_or(own, |other| own.max(other)),
        }
    }

    fn php_included(&self) -> &HashSet<FileId> {
        self.memory.php.included.get_or_init(|| {
            let own = self.facts.imports.iter().filter(|(_, import)| import.by_require());
            let files = own.filter_map(|(_, import)| match self.php_file(&import.from) {
                ImportTarget::File(file) => Some(file),
                _ => None,
            });
            files.collect()
        })
    }

    /// The file that a written path names: below the directory of this one, or below the project.
    fn php_file(&self, from: &str) -> ImportTarget {
        if from.is_empty() {
            return ImportTarget::Missing;
        }
        let own = directory_of(self.reader.path_of(self.file)).unwrap_or_default();
        let mut places = vec![join(own, from)];
        // Where the program was started decides about a path without a directory. Mostly that is the project.
        if !from.starts_with(['.', '/']) {
            places.push(join(&self.reader.rules().root, from));
            places.dedup();
        }
        let found: Vec<_> = places.iter().filter_map(|path| self.reader.standing(path)).collect();
        match found[..] {
            [] => {
                self.sought.borrow_mut().extend(places.into_iter().map(|path| (path.into(), "".into(), 0)));
                ImportTarget::Missing
            }
            [Standing::File(file, language)] => {
                self.reached.borrow_mut().extend(language.is_none().then_some(file));
                ImportTarget::File(file)
            }
            [Standing::Closed(file)] => {
                self.reached.borrow_mut().push(file);
                ImportTarget::File(file)
            }
            _ => ImportTarget::Missing,
        }
    }

    /// Where a clause or a written path leads. A name that the project does not have says at least where its file would be.
    pub(crate) fn php_target(&self, id: Option<ImportId>, from: &str) -> Lead<ImportTarget> {
        let Some(import) = id.map(|id| &self.facts.imports[id]) else { return Lead::only(ImportTarget::Missing) };
        if import.by_require() {
            return Lead::only(self.php_file(&import.from));
        }
        let name = match import.kind {
            ImportKind::Named(name) => self.facts.name(name),
            _ => Name::new(&Room::Type.full(from)),
        };
        let found = match self.php_declared(self.file, name) {
            Said::Here(found) | Said::Perhaps(found) => self.item_behind(found).map(|item| item.symbol.file),
            _ => None,
        };
        if let Some(file) = found {
            // The use of a short name says it already.
            let is_short = import.kind == ImportKind::Around;
            return Lead::only(if is_short { ImportTarget::Outside } else { ImportTarget::File(file) });
        }
        let places = self.reader.build_manifests(self.file, MANIFEST).flat_map(|(_, manifest)| match manifest {
            Manifest::Composer(composer) => composer.places(from).collect(),
            _ => Vec::new(),
        });
        for path in places {
            match self.reader.standing(&path) {
                None => self.sought.borrow_mut().push((path.into(), "".into(), 0)),
                Some(Standing::File(_, Some(_))) => {}
                Some(Standing::File(file, None) | Standing::Closed(file)) => {
                    self.reached.borrow_mut().push(file);
                    return Lead { is_dependency_only: true, ..Lead::only(ImportTarget::File(file)) };
                }
            }
        }
        Lead::only(ImportTarget::Outside)
    }
}
