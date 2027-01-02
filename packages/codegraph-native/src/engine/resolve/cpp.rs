//! What a name means in C and C++.
//!
//! All files share one table of names. Which of them a file sees follows from what it includes, directly or through others
//! ([`Resolver::cpp_sees`]). A declaration and its body are one thing, wherever the body stands: a file that nobody includes
//! can have it, if it sees the declaration itself.

use std::collections::VecDeque;
use std::sync::LazyLock;

use super::cpp_calls::Choice;
use super::ty::{Origin, Ty};
use super::*;
use crate::engine::facts::cpp::{is_loud, HIDDEN, MACROS, TAGS};
use crate::engine::facts::flags::cpp as marks;
use crate::engine::facts::{Family, Language, List, Part, Properties, ROOT_PATH, Scope, TypePath, name_in, numbered_path, of_values};
use crate::engine::name::HashedSet;
use crate::engine::tables::{directory_of, Manifest, join, Candidates, End, Given, Key, Row, Standing as At, Stars, Written};
use crate::engine::text::Span;

/// How many files of one name are looked at for the end of a path in an `#include`.
const MAX_NAMESAKES: usize = 64;

/// The headers of C itself and of the usual systems, which a project hardly means behind `<`.
pub(crate) static STANDARD: LazyLock<HashedSet<Name>> = LazyLock::new(|| {
    let names = "assert complex ctype errno fenv float inttypes iso646 limits locale math setjmp signal stdalign stdarg \
        stdatomic stdbool stddef stdint stdio stdlib stdnoreturn string tgmath threads time uchar wchar wctype \
        dirent fcntl getopt glob io poll pthread regex sched semaphore strings termios unistd windows";
    names.split_whitespace().map(|name| Name::new(&format!("{name}.h"))).collect()
});

/// A header gives all of its names to whoever includes it.
static KEPT: LazyLock<HashedSet<Name>> = LazyLock::new(HashedSet::default);

/// What is kept while one file is resolved.
#[derive(Default)]
pub(crate) struct Memory {
    seen: OnceCell<(Vec<FileId>, HashedSet<FileId>)>,
    is_closed: OnceCell<bool>,
    sources: RefCell<HashedMap<ThingKey, Rc<Sources>>>,
    /// See [`Resolver::cpp_hidden`].
    hidden: OnceCell<Vec<ThingKey>>,
    /// The part of a namespace that stands for it, by its path: in the files that this one sees, in the file itself, and
    /// whether a macro opens one as well.
    parts: RefCell<HashedMap<TypePath, Opened>>,
    /// What a class above another one has under a name, itself or from those above it.
    above: RefCell<HashedMap<(ThingKey, Name, Usage, bool, Option<UseId>), Said>>,
    /// See [`Resolver::cpp_calls`].
    pub(super) calls: OnceCell<std::collections::HashMap<UseId, List>>,
    /// See [`Resolver::cpp_joined`].
    joined: OnceCell<HashedSet<UseId>>,
    /// See [`Resolver::cpp_moved`].
    moved: OnceCell<HashedSet<FileId>>,
    /// See [`Resolver::is_joining`].
    joining: RefCell<HashedMap<(Name, usize), bool>>,
    /// From where on in the text of this file another one is a part of it.
    starts: OnceCell<HashedMap<FileId, u32>>,
    /// What the names of templates are given.
    given: OnceCell<HashedMap<UseId, List>>,
    /// See [`Resolver::local_tag`].
    tags: OnceCell<HashedMap<(ScopeId, Name), Vec<DeclId>>>,
}

type Opened = (Option<Symbol>, Option<Symbol>);

/// Where a class or a namespace has names from that it does not declare itself.
/// The file of a directive, and where it stands there.
type Start = (FileId, u32);

#[derive(Clone, Default)]
pub(super) struct Sources {
    /// The namespaces that a `using namespace` opens, and those that are open anyway: `inline namespace v1 {}`.
    spaces: Vec<(ThingKey, Start)>,
    /// Those of them that stand in the namespace that opens them. What it has itself does not hide their names.
    inside: Vec<ThingKey>,
    /// The names that a `using kit::size;` takes, with what has them, and if that is a class, which one.
    given: Vec<(Name, ThingKey, Option<Symbol>, Start)>,
    /// The names that a `using std::size;` takes from outside.
    taken: Vec<Name>,
    /// Those that one takes from a place that nobody knows.
    lost: Vec<Name>,
    /// The classes directly above.
    pub above: Vec<(ThingKey, Symbol)>,
    /// Those of them that follow from a parameter of a template. A bare name never means what they have.
    dependent: Vec<ThingKey>,
    pub is_outside: bool,
    pub is_unknown: bool,
    /// Whether one of them follows from a parameter of a template.
    is_dependent: bool,
}

fn is_function(found: &Found) -> bool {
    found.kind == DeclKind::Function
}

/// Whether a file is one that a compiler is given, and that others do not include.
pub(crate) fn is_source(path: &str) -> bool {
    let end = path.rsplit('.').next().unwrap_or_default();
    ["c", "cc", "cpp", "cxx"].iter().any(|source| source.eq_ignore_ascii_case(end))
}

fn values(key: ThingKey) -> ThingKey {
    ThingKey(of_values(key.0))
}

/// Asks each file that a file sees, itself first and then the nearest.
pub(crate) fn included<T>(reader: &Reader, file: FileId, ask: impl FnOnce(&[FileId]) -> T) -> T {
    includes(reader, file, |files, _| ask(files))
}

/// The same with whether an `#include` leads nowhere, so that the file can see more.
fn includes<T>(reader: &Reader, file: FileId, ask: impl FnOnce(&[FileId], bool) -> T) -> T {
    // No header has this name, so nobody has it, and that answer says who could.
    let ends = reader.ends(Given { module: file, name: Name::new("#include") });
    let rest = ends.as_ref().and_then(|ends| ends.places.iter().find_map(|end| if let End::Nobody(rest) = end { Some(rest) } else { None }));
    match rest {
        Some(rest) => ask(&rest.spreading, rest.is_open),
        None => ask(&[file], true),
    }
}

impl<'g> Resolver<'g> {
    /// Where an `#include` leads: beside the file, below the root, or to the only file with such an end of its path.
    pub(crate) fn cpp_include(&self, import: Option<ImportId>, from: &str) -> ImportTarget {
        let from = import.map_or(from, |import| &self.facts.imports[import].from);
        if from.starts_with('#') {
            return ImportTarget::Missing;
        }
        if !from.starts_with(['"', '<']) {
            let mut all = self.reader.in_package(self.unit, Name::new(from));
            return match (all.next(), all.next()) {
                (Some(only), None) => ImportTarget::File(only),
                (None, _) => ImportTarget::Outside,
                _ => ImportTarget::Missing,
            };
        }
        let (path, is_quoted) = (from.trim_matches(['"', '<', '>']), from.starts_with('"'));
        let at = |path: &str| {
            let (At::File(file, _) | At::Closed(file)) = self.reader.standing(path)?;
            self.reached.borrow_mut().push(file);
            Some(ImportTarget::File(file))
        };
        let stands = |directory: &str| at(&join(directory, path));
        let (own, root) = (directory_of(self.reader.path_of(self.file)).unwrap_or_default(), &*self.reader.rules().root);
        let (near, top) = (stands(own).filter(|_| is_quoted), stands(root));
        if is_quoted && near.is_none() {
            // A file that nobody lists comes before all others if it stands beside this one.
            self.sought.borrow_mut().push((join(own, path).into(), "".into(), 0));
        }
        // `<kit.h>` can be a header of the system, unless an option of the build or a folder for headers says otherwise.
        // The language has `<math.h>` itself.
        let is_plain = !is_quoted && !path.contains('/');
        let is_standard = is_plain && STANDARD.contains(&Name::new(path));
        if let Some(found) = near.or(top).filter(|_| !is_plain) {
            return found;
        }
        // What the options of the build say counts for a path that says too little.
        let told = || match self.reader.manifest(&format!("{own}/.redirects"))? {
            Manifest::Redirects(rows) => {
                let (_, [path, _]) = rows.iter().find(|(name, _)| *name == Name::new(from.trim_matches('"')))?;
                // Nobody lists a file without the end of one in C or C++.
                at(path).or_else(|| {
                    self.sought.borrow_mut().push((path.clone(), "".into(), 0));
                    None
                })
            }
            _ => None,
        };
        if is_standard {
            return told().unwrap_or(if top.is_some() { ImportTarget::Missing } else { ImportTarget::Outside });
        }
        let mut end = path;
        while let Some(rest) = end.strip_prefix("../").or(end.strip_prefix("./")) {
            end = rest;
        }
        let name = Name::new(end.rsplit('/').next().unwrap_or(end));
        let all: Vec<_> = self.reader.modules(Family::Cpp, self.reader.rules().key(""), name).take(MAX_NAMESAKES).collect();
        let is_it = |file: FileId| self.reader.path_of(file).strip_suffix(end).is_some_and(|rest| rest.ends_with('/'));
        let mut found = all.iter().map(|(file, ..)| *file).filter(|file| is_it(*file));
        let is_for_headers = |file: FileId| {
            let folder = directory_of(self.reader.path_of(file)).unwrap_or_default();
            matches!(folder.rsplit('/').next(), Some("include" | "inc"))
        };
        match (found.next(), found.next()) {
            (Some(only), None) if all.len() < MAX_NAMESAKES && (!is_plain || is_for_headers(only)) => ImportTarget::File(only),
            (first, _) => told().unwrap_or_else(|| {
                if is_quoted && first.is_none() {
                    // It can be a file without the end of one in C or C++, which nobody lists.
                    self.sought.borrow_mut().push((join(root, path).into(), "".into(), 0));
                }
                if is_quoted || first.is_some() { ImportTarget::Missing } else { ImportTarget::Outside }
            }),
        }
    }

    /// The files that a file includes. Whoever includes it gets all that they have.
    pub(crate) fn cpp_passes(&self) -> Passes {
        let mut stars = Stars { spreads: true, kept: Some(&KEPT), ..Stars::NONE };
        for id in self.facts.imports.ids() {
            match self.cpp_include(Some(id), "") {
                // Nobody reads a file of another language, which can declare anything.
                ImportTarget::File(file) if self.reader.unit(file) != Some(self.unit) => stars.is_open = true,
                ImportTarget::File(file) if !stars.all_of.contains(&file) => stars.all_of.push(file),
                ImportTarget::Missing => stars.is_open = true,
                _ => {}
            }
        }
        Passes::new(Vec::new(), stars)
    }

    /// Asks each file that a file sees, itself first and then the nearest.
    fn cpp_included<T>(&self, file: FileId, ask: impl FnOnce(&[FileId]) -> T) -> T {
        included(&self.reader, file, ask)
    }

    fn cpp_seen(&self) -> &(Vec<FileId>, HashedSet<FileId>) {
        let seen = || self.cpp_included(self.file, |files| (files.to_vec(), files.iter().copied().collect()));
        self.memory.cpp.seen.get_or_init(seen)
    }

    /// Whether the text of a file is a part of this one.
    fn cpp_sees(&self, file: FileId) -> bool {
        file == self.file || self.cpp_seen().1.contains(&file)
    }

    /// Whether this file sees nothing but what it includes. A header can rely on what stands before it wherever it is
    /// included.
    fn is_closed(&self) -> bool {
        let is_closed = || is_source(self.reader.path_of(self.file)) && includes(&self.reader, self.file, |_, is_open| !is_open);
        *self.memory.cpp.is_closed.get_or_init(is_closed)
    }

    /// Where the first `#include` stands that brings a file.
    fn cpp_start(&self, file: FileId) -> Option<u32> {
        let starts = self.memory.cpp.starts.get_or_init(|| {
            let mut starts = HashedMap::default();
            for (id, import) in self.facts.imports.iter() {
                let (ImportTarget::File(file), Some(span)) = (self.cpp_include(Some(id), ""), import.imported_span) else { continue };
                self.cpp_included(file, |files| files.iter().for_each(|file| {
                    let first = starts.entry(*file).or_insert(span.start);
                    *first = span.start.min(*first);
                }));
            }
            starts
        });
        starts.get(&file).copied()
    }

    /// The files that an `#include` in a namespace or a class brings.
    fn cpp_moved(&self) -> HashedSet<FileId> {
        let moved = self.facts.imports.iter().filter(|(_, import)| matches!(self.facts.scopes[import.scope].kind, ScopeKind::Namespace | ScopeKind::Type));
        let files = moved.filter_map(|(id, _)| if let ImportTarget::File(file) = self.cpp_include(Some(id), "") { Some(file) } else { None });
        files.flat_map(|file| self.cpp_included(file, <[FileId]>::to_vec)).collect()
    }

    pub(super) fn cpp_top(&self) -> ThingKey {
        ThingKey::new(self.unit, self.file, ROOT_PATH)
    }

    fn is_bare(&self, ask: &Ask) -> bool {
        ask.id.is_some_and(|id| self.facts.uses[id].place == Place::Bare)
    }

    pub(crate) fn cpp_has(&self, ask: &Ask, of: &Ty<'g>) -> Said {
        const UNKNOWN: Said = Said::Unread(Reason::UnknownReceiver);
        match of.clone().value().unapplied() {
            Ty::Named { key, kind: DeclKind::Namespace, .. } | Ty::Inline(key, None) => {
                self.cpp_space(ask, values(key), None, false)
            }
            Ty::Named { key, symbol, .. } | Ty::Inline(key, Some(symbol)) => {
                self.cpp_space(ask, values(key), Some(symbol), false)
            }
            // An array stands for its first element.
            Ty::Sequence(of) => self.cpp_has(ask, &of),
            // Nobody looks into a base that a parameter of a template stands for, unless the code writes `this->`.
            Ty::Parameter { .. } if self.is_bare(ask) => Said::No,
            Ty::Plain => Said::No,
            // The class that a macro gets, whose members the body behind it can know: `KIT_TEST_F(Fixture, size) {}`.
            Ty::Pointer(of) if self.is_bare(ask) => match self.cpp_has(ask, &of) {
                Said::Here(found) | Said::Perhaps(found) => Said::Perhaps(found),
                _ => Said::No,
            },
            Ty::Outside(Origin::Handed) => UNKNOWN,
            Ty::Outside(_) => Said::Outside(None),
            _ => UNKNOWN,
        }
    }

    /// What the top of all files has under a name.
    pub(crate) fn cpp_beyond(&self, ask: &Ask) -> Said {
        let said = self.cpp_space(ask, self.cpp_top(), None, false);
        // What stands behind `KIT_BEGIN` is in the namespace that the macro opens. Nobody knows where that ends.
        let inner = self.cpp_hidden().iter().find_map(|space| match self.cpp_space(ask, *space, None, false) {
            Said::Here(found) | Said::Perhaps(found) => Some(found),
            _ => None,
        });
        match (said, inner) {
            (Said::Here(found) | Said::Perhaps(found), Some(other)) if found == other => said,
            (_, Some(other)) => Said::Perhaps(other),
            _ => said,
        }
    }

    /// The namespaces that the macros of this file open.
    fn cpp_hidden(&self) -> &[ThingKey] {
        self.memory.cpp.hidden.get_or_init(|| {
            let (mut names, mut found) = (HashedSet::default(), Vec::new());
            for (id, each) in self.facts.uses.iter().filter(|(_, each)| each.place == Place::Bare && is_loud(self.facts.text(each.name))) {
                let is_outside = matches!(self.facts.scopes[each.scope].kind, ScopeKind::Module | ScopeKind::Namespace);
                if !is_outside || !names.insert(self.name_of(id)) {
                    continue;
                }
                let ask = Ask { file: self.file, id: Some(id), name: self.name_of(id), usage: Usage::Read, scope: None };
                let macros = self.cpp_macro(&ask, true).map(|(found, _)| self.sets_of(found)).unwrap_or_default();
                for item in macros.into_iter().filter_map(|target| self.item_behind(target.into())) {
                    let Typing::Written(term) = item.typing else { continue };
                    let term = item.written(term);
                    let Term::OneOf(all) = term.term() else { continue };
                    let spaces = term.list(all).filter_map(|space| if let Term::Space(path) = space.term() { Some(path) } else { None });
                    found.extend(spaces.map(|path| ThingKey::new(self.unit, self.file, path)));
                }
            }
            found
        })
    }

    /// What a namespace or a class has under a name, in whichever files its parts stand: its own first, then what a `using`
    /// opens in it, then what the classes above have.
    fn cpp_space(&self, ask: &Ask, key: ThingKey, class: Option<Symbol>, is_above: bool) -> Said {
        let is_it = |path| key == ThingKey::new(self.unit, self.file, path);
        if is_it(MACROS) {
            return self.cpp_macro(ask, true).map_or(Said::Outside(None), |(found, _)| Said::Here(found));
        }
        if is_it(TAGS) {
            if let Some(own) = self.local_tag(ask) {
                return Said::Here(Resolution::Local(own));
            }
            let mut known = self.reader.names(self.unit, Meaning::TYPE, ask.name);
            known.found.retain(|each| !each.flags.has(Flags::ALIAS));
            return match self.cpp_choice(ask, known, None, &[]) {
                // The class can stand in a namespace, and something nearer has the name that is no class.
                Said::No if self.facts.language != Language::C && self.reader.has_type(self.unit, ask.name) => {
                    Said::Unread(Reason::UnknownReceiver)
                },
                // `struct row *by;` is all that the program says about it.
                Said::No => Said::Given,
                said => said,
            };
        }
        let own = self.cpp_level(ask, key, class, &[]);
        let is_inner = class.is_none() && key != self.cpp_top();
        if own != Said::No && !(is_inner && self.is_beyond_reach(ask, own)) {
            let is_call = matches!(ask.usage, Usage::Call(_)) && matches!(own, Said::Here(_) | Said::Perhaps(_));
            let (more, is_open) = if is_call { self.cpp_more(ask, key, class) } else { (Vec::new(), false) };
            let all = if more.is_empty() { self.cpp_beside_opened(ask, key, class, own) } else { self.cpp_level(ask, key, class, &more) };
            return match all {
                Said::Here(found) if is_open => Said::Perhaps(found),
                said => said,
            };
        }
        // The names of an enum without `class` belong to what is around it.
        if let Some(of) = class.and_then(|class| self.item_of(class)).filter(|item| item.kind == DeclKind::Enum) {
            let around = self.type_key(of.symbol.file, of.container);
            return around.map_or(Said::No, |around| self.cpp_own(ask, values(around), class, &[]));
        }
        let sources = self.cpp_sources(ask, key);
        let opened = sources.spaces.iter().filter(|(_, start)| class.is_some() || self.is_open_at(ask, *start));
        let spaces = opened.map(|(space, _)| self.cpp_own(ask, *space, None, &[]));
        let brought: Vec<_> = spaces.chain(self.cpp_given(ask, &sources)).collect();
        // `using Left::size; using Right::size;`: the arguments choose among all of them.
        let called: Option<Vec<_>> = brought.iter().filter(|said| **said != Said::No).map(|said| if let Said::Here(found) = said { Some(*found) } else { None }).collect();
        let chosen = called.filter(|all| all.len() > 1 && all.iter().any(|found| *found != all[0])).and_then(|all| self.cpp_best(ask.id?, &all));
        let brought = chosen.map_or_else(|| self.equals(brought.into_iter()), Said::Here);
        if sources.taken.contains(&ask.name) && brought == Said::No {
            return if matches!(ask.usage, Usage::Call(_)) { Said::Outside(None) } else { Said::Given };
        }
        if sources.lost.contains(&ask.name) && brought == Said::No {
            return Said::Unread(Reason::UnknownReceiver);
        }
        if brought != Said::No {
            let is_near = sources.given.iter().any(|(name, ..)| *name == ask.name);
            return match brought {
                _ if !is_near && self.is_in_class(ask, key) => Said::No,
                // Another namespace that is opened here can have the name too, and nobody knows which one that is.
                Said::Here(found) if !is_near && sources.is_unknown => Said::Perhaps(found),
                _ => brought,
            };
        }
        // Only for the template itself does it follow from a parameter what such a class is.
        let bare = |key: &ThingKey| !is_above && self.is_bare(ask) && sources.dependent.contains(key);
        let above = self.equals(sources.above.iter().filter(|(key, _)| !bare(key)).map(|(key, class)| self.cpp_above(ask, *key, *class)));
        match above {
            Said::Here(_) | Said::Perhaps(_) | Said::Given => above,
            _ if sources.is_unknown || sources.is_dependent && !self.is_bare(ask) => {
                Said::Unread(Reason::UnknownReceiver)
            }
            Said::No if sources.is_outside => Said::Outside(None),
            _ => above,
        }
    }

    /// What a namespace has itself, with what a `using namespace` opens that stands in it. Neither hides the other, so both
    /// are one thing: `typedef kit::Row Row;` behind `using namespace kit;`.
    fn cpp_beside_opened(&self, ask: &Ask, key: ThingKey, class: Option<Symbol>, own: Said) -> Said {
        let (Said::Here(found) | Said::Perhaps(found), None, false) = (own, class, self.reader.is_trusting) else { return own };
        let sources = self.cpp_sources(ask, key);
        let opened = sources.spaces.iter().filter(|(space, start)| sources.inside.contains(space) && self.is_open_at(ask, *start));
        let others = opened.filter_map(|(space, _)| if let Said::Here(other) = self.cpp_own(ask, *space, None, &[]) { Some(other) } else { None });
        let others: Vec<_> = others.filter(|other| *other != found).collect();
        if others.is_empty() {
            return own;
        }
        let targets = self.parted(std::iter::once(found).chain(others).map(|each| self.as_shared(each))).0;
        let rest = Some(Resolution::Ambiguous(Reason::SeveralMembers));
        Said::Here(Resolution::OneOf(self.set(Set { targets: targets.into(), rest, is_one: false })))
    }

    /// Whether no include brings what a namespace has, and everybody sees something else of the name.
    fn is_beyond_reach(&self, ask: &Ask, said: Said) -> bool {
        let Said::Perhaps(found) = said else { return false };
        let is_seen = |each: Target| self.item_behind(each.into()).is_some_and(|item| self.cpp_sees(item.symbol.file));
        self.is_closed() && !self.sets_of(found).into_iter().any(is_seen)
            && matches!(self.cpp_space(ask, self.cpp_top(), None, false), Said::Here(_))
    }

    /// The class or enum that a function declares before a `struct Row` in it.
    fn local_tag(&self, ask: &Ask) -> Option<DeclId> {
        let asking = &self.facts.uses[ask.id?];
        let is_tag = |own: &Decl| is_type(own.kind) && own.flags.has(Flags::LOCAL) && !own.flags.has(Flags::ALIAS) && !own.flags.has(Flags::TYPE_PARAMETER);
        let known = self.memory.cpp.tags.get_or_init(|| {
            let mut known = HashedMap::<_, Vec<_>>::default();
            for (id, own) in self.facts.decls.iter().filter(|(_, own)| is_tag(own)) {
                known.entry((own.scope, self.facts.name(own.name))).or_default().push(id);
            }
            known
        });
        let is_before = |id: &&DeclId| self.facts.decls[**id].span.start < asking.span.start;
        let mut scopes = self.facts.scopes_from(asking.scope).filter(|_| !known.is_empty());
        scopes.find_map(|(scope, _)| known.get(&(scope, ask.name))?.iter().rfind(is_before).copied())
    }

    /// The functions of a name that a `using` puts beside those that a namespace or a class has itself, and whether a
    /// parameter of a template decides where it takes them from.
    fn cpp_more(&self, ask: &Ask, key: ThingKey, class: Option<Symbol>) -> (Vec<Found>, bool) {
        let sources = self.cpp_sources(ask, key);
        let is_open = sources.given.iter().any(|(name, holder, ..)| *name == ask.name && sources.dependent.contains(holder));
        let given = sources.given.iter().filter(|(name, ..)| *name == ask.name).map(|(_, holder, _, start)| (holder, start));
        let spaces = sources.spaces.iter().map(|(space, start)| (space, start));
        let all = given.chain(spaces).filter(|(_, start)| class.is_some() || self.is_open_at(ask, **start));
        let found = all.flat_map(|(holder, _)| self.reader.members(*holder, Meaning::VALUE, ask.name).found);
        let mut found: Vec<_> = found.filter(|each| is_function(each) && self.cpp_sees(each.symbol.file)).collect();
        if class.is_some() && !found.is_empty() {
            // What a class has itself takes the place of one with the same parameters that a `using` brings.
            let own = self.reader.members(key, Meaning::VALUE, ask.name).found;
            let own: Vec<_> = own.iter().filter_map(|each| self.item_of(each.symbol)).collect();
            found.retain(|each| self.item_of(each.symbol).is_none_or(|each| !own.iter().any(|own| self.cpp_takes_same(own, &each))));
        }
        (found, is_open)
    }

    /// Where a `using` stands that a file writes.
    fn start_of(&self, written: Written<'g>) -> Start {
        let mut own = self.facts.bases.iter().filter(|base| written.is_own() && base.term == written.id().2);
        (written.file(), own.next().and_then(|base| base.at).map_or(0, |at| at.start))
    }

    /// Whether a `using` stands before the name that is asked for, in this file or in one that it includes.
    fn is_open_at(&self, ask: &Ask, (file, start): Start) -> bool {
        let start = if file == self.file { Some(start) } else { self.cpp_start(file) };
        ask.id.is_none_or(|id| start.is_none_or(|start| start <= self.facts.uses[id].span.start))
    }

    /// Whether a function opens a namespace here and stands in a class or another namespace that has the name. What the
    /// `using namespace` brings stands outside of both.
    fn is_in_class(&self, ask: &Ask, key: ThingKey) -> bool {
        let scopes = ask.id.into_iter().flat_map(|id| self.facts.scopes_from(self.facts.uses[id].scope));
        let mut around = scopes.filter_map(|(_, scope)| match scope.opening {
            Some(Opening::MembersOf(of)) => Some((scope.kind, self.eval_value(self.own(of)))),
            _ => None,
        });
        let is_here = |(kind, ty): &(ScopeKind, Ty<'g>)| {
            matches!(kind, ScopeKind::Block | ScopeKind::Function) && matches!(ty, Ty::Inline(own, None) if values(*own) == key)
        };
        around.any(|each| is_here(&each)) && around.any(|(kind, ty)| {
            let is_space = matches!(ty, Ty::Inline(_, None) | Ty::Named { kind: DeclKind::Namespace, .. });
            (!is_space || kind == ScopeKind::Namespace) && self.cpp_has(ask, &ty) != Said::No
        })
    }

    /// What a class above another one has. A class can be above another one in many ways, and even above itself in broken
    /// code.
    fn cpp_above(&self, ask: &Ask, key: ThingKey, class: Symbol) -> Said {
        // The arguments of a call choose, so each has an answer of its own.
        let wanted = (key, ask.name, ask.usage, self.is_bare(ask), ask.id.filter(|_| matches!(ask.usage, Usage::Call(_))));
        if let Some(known) = self.memory.cpp.above.borrow().get(&wanted) {
            return *known;
        }
        self.memory.cpp.above.borrow_mut().insert(wanted, Said::No);
        let said = self.bounded(Said::Unread(Reason::TooFar), || self.cpp_space(ask, key, Some(class), true));
        self.memory.cpp.above.borrow_mut().insert(wanted, said);
        said
    }

    fn cpp_given<'a>(&'a self, ask: &'a Ask, sources: &'a Sources) -> impl Iterator<Item = Said> + use<'a, 'g> {
        let own = sources.given.iter().filter(|(name, _, class, start)| *name == ask.name && (class.is_some() || self.is_open_at(ask, *start)));
        own.map(|(_, holder, class, (file, start))| {
            // `using kit::size;` takes only the functions that stand before it, which nobody here follows.
            let all = self.reader.members(*holder, Meaning::VALUE, ask.name).found;
            let is_behind = |each: &Found| is_function(each) && *file == self.file && self.own_start(each).is_some_and(|at| at > *start);
            if class.is_none() && all.iter().any(is_behind) {
                let before = all.iter().find(|each| !is_behind(each)).filter(|_| self.reader.is_trusting);
                let all = || self.at_most(all.iter().map(|each| each.symbol), Reason::SeveralMembers);
                return Said::Here(before.map_or_else(all, |each| self.found(each)));
            }
            self.bounded(Said::Unread(Reason::TooFar), || self.cpp_space(ask, *holder, *class, true))
        })
    }

    /// What one namespace or class has itself. The own name of a class is one of them, which also stands for its constructors.
    fn cpp_level(&self, ask: &Ask, key: ThingKey, class: Option<Symbol>, more: &[Found]) -> Said {
        match class.and_then(|class| self.item_of(class)) {
            // `struct status { int status; };`
            Some(item) if is_type(item.kind) && item.name == ask.name && !self.has_field(ask, key) => {
                let symbol = self.class_around(ask, |own| own.path == item.path).unwrap_or(item.symbol);
                Said::Here(self.found(&Found { symbol, kind: item.kind, flags: item.flags, ty: key }))
            }
            _ => self.cpp_own(ask, key, class, more),
        }
    }

    /// Whether a class has a value with the name that is asked for, which takes the place of its own.
    fn has_field(&self, ask: &Ask, key: ThingKey) -> bool {
        let own = self.reader.members(key, Meaning::VALUE, ask.name).found;
        ask.usage != Usage::Qualifier && ask.usage != Usage::Type && own.iter().any(|each| each.kind == DeclKind::Variable && !marks::picky(each.flags))
    }

    /// The class whose body a use stands in. The arms of an `#if` can each have one of the name.
    fn class_around(&self, ask: &Ask, is_it: impl Fn(&Decl) -> bool) -> Option<Symbol> {
        let mut scopes = self.facts.scopes_from(self.facts.uses[ask.id?].scope);
        let own = scopes.find_map(|(_, scope)| scope.decl.filter(|own| is_type(self.facts.decls[*own].kind) && is_it(&self.facts.decls[*own])));
        own.map(|own| Symbol { file: self.file, stable: self.facts.decls[own].stable })
    }

    /// What a namespace or a class declares itself.
    pub(super) fn cpp_own(&self, ask: &Ask, key: ThingKey, class: Option<Symbol>, more: &[Found]) -> Said {
        let is_before = ask.usage == Usage::Qualifier;
        if is_before && class.is_none() && ask.name == Name::new("std") {
            return Said::Outside(None);
        }
        let space = Some(key).filter(|_| is_before && class.is_none()).and_then(|key| self.reader.namespace(key, ask.name));
        if let Some(space) = space {
            let said = self.cpp_part(ask, space);
            // A class that this file sees comes before a namespace that it does not see.
            let is_class = |each: &Found| is_type(each.kind) && self.cpp_sees(each.symbol.file);
            let is_hidden = said == Said::Perhaps(Resolution::Target(space)) && !self.cpp_sees(space.file);
            if !is_hidden || !self.cpp_found(key, Meaning::TYPE, ask.name).0.found.iter().any(is_class) {
                return said;
            }
        }
        let meaning = if is_before { Meaning::TYPE } else { ask.usage.meaning(self.rules) };
        let (mut known, place) = self.cpp_found(key, meaning, ask.name);
        // What nobody has read in a file that this one does not see says nothing here.
        known.is_open = known.is_open && self.is_left_open(place);
        if known.found.iter().any(is_function) {
            known.found.extend(more);
        }
        // What an `#include` in a namespace brings stands in there.
        let moved = self.memory.cpp.moved.get_or_init(|| self.cpp_moved());
        if !moved.is_empty() && known.found.iter().any(|each| moved.contains(&each.symbol.file)) {
            known.found.retain(|each| !moved.contains(&each.symbol.file));
            known.is_open = true;
        }
        self.cpp_choice(ask, known, class, more)
    }

    /// What all files together have under a name in a namespace or a class, and the key of it.
    fn cpp_found(&self, holder: ThingKey, meaning: Meaning, name: Name) -> (Candidates, Key) {
        if holder == self.cpp_top() {
            (self.reader.names(self.unit, meaning, name), Key::Name(self.unit, meaning, name))
        } else {
            (self.reader.members(holder, meaning, name), Key::Member(holder, meaning, name))
        }
    }

    /// Whether a file that this one sees has a name there that no rule took.
    fn is_left_open(&self, key: Key) -> bool {
        self.reader.rows(key).any(|(file, row)| matches!(row, Row::Open) && self.cpp_sees(file))
    }

    /// The part of a namespace that this file sees first. All parts have one identity.
    fn cpp_part(&self, ask: &Ask, space: Symbol) -> Said {
        let Some(path) = self.item_of(space).map(|item| item.path) else { return Said::No };
        let known = self.memory.cpp.parts.borrow().get(&path).copied();
        let (other, own) = known.unwrap_or_else(|| {
            let found = self.cpp_find_part(path);
            self.memory.cpp.parts.borrow_mut().insert(path, found);
            found
        });
        let start = |own: &Symbol| self.facts.decl_with_stable(own.stable).map_or(0, |own| self.facts.decls[own].span.start);
        // A part further down in the file is none yet.
        let is_open = |own: &Symbol| ask.id.is_none_or(|id| start(own) <= self.facts.uses[id].span.start);
        let is_usual = |part: Symbol| self.item_of(part).is_some_and(|item| !marks::unusual(item.flags) && !marks::chosen(item.flags));
        let (near, is_first) = (own.filter(is_open), |own: &Symbol| self.is_first(*own));
        match near.filter(is_first).or(other).or(near) {
            Some(part) if is_usual(part) => Said::Here(Resolution::Target(part)),
            part => Said::Perhaps(Resolution::Target(part.or(own).unwrap_or(space))),
        }
    }

    /// Whether its file includes nothing of the project before a part of a namespace.
    fn is_first(&self, part: Symbol) -> bool {
        self.item_of(part).is_some_and(|item| marks::first(item.flags))
    }

    fn cpp_find_part(&self, path: TypePath) -> Opened {
        let part_in = |file: FileId| {
            let all = (1..).map_while(|nth| self.item_of(Symbol { file, stable: numbered_path(path, nth) }));
            let mut first = None;
            for part in all.take(MAX_NAMESAKES) {
                if !marks::unusual(part.flags) {
                    return Some(part.symbol);
                }
                first = first.or(Some(part.symbol).filter(|_| !part.flags.has(Flags::UNLISTED)));
            }
            first
        };
        // A part that the code writes itself says more than one in a macro.
        let is_plain = |part: &Symbol| self.item_of(*part).is_some_and(|item| !item.flags.has(Flags::UNLISTED));
        let others = || self.cpp_seen().0.iter().filter(|file| **file != self.file).filter_map(|file| part_in(*file));
        let mut first = others().find(is_plain).or_else(|| others().next());
        // What the text has first stands in the file that the others include.
        for _ in 0..MAX_NAMESAKES {
            let Some(at) = first else { break };
            let is_new = |file: &&FileId| ![at.file, self.file].contains(*file) && self.cpp_sees(**file);
            let deeper = self.cpp_included(at.file, |files| files.iter().filter(is_new).find_map(|file| part_in(*file)));
            // Two files can include each other. Then the one counts that has its own part before.
            let is_circle = |other: FileId| self.cpp_included(other, |files| files.contains(&at.file));
            let Some(deeper) = deeper.filter(|part| !is_circle(part.file) || self.is_first(*part) && !self.is_first(at)) else { break };
            first = Some(deeper);
        }
        // What a macro opens is only likely, and its name stands in the macro.
        (first, part_in(self.file))
    }

    fn is_opened_by_macro(&self, name: Name) -> bool {
        let hidden = self.reader.members(ThingKey::new(self.unit, self.file, HIDDEN), Meaning::VALUE, name).found;
        hidden.iter().any(|each| self.cpp_sees(each.symbol.file))
    }

    /// What the declarations of a name in one place mean here. Those of a class count if they stand in it, and the others of
    /// it wherever they are.
    fn cpp_choice(&self, ask: &Ask, known: Candidates, class: Option<Symbol>, more: &[Found]) -> Said {
        let Candidates { mut found, is_open } = known;
        found.retain(|each| !marks::constructor(each.flags));
        // `{ int size(int); size(1); }`: in there nothing else of the name counts, and outside of it that declaration does not.
        let near: Vec<_> = found.iter().filter(|each| is_of_block(each.flags) && self.is_in_block(ask, each)).copied().collect();
        found.retain(|each| if near.is_empty() { !is_of_block(each.flags) } else { near.iter().any(|own| is_one(own, each)) });
        if found.is_empty() {
            return if is_open { Said::Unread(Reason::Unsupported) } else { Said::No };
        }
        if ask.usage.meaning(self.rules) == Meaning::VALUE && found.iter().any(|each| !is_type(each.kind)) {
            found.retain(|each| !is_type(each.kind));
        }
        // A template for certain arguments, beside the one for all others.
        let is_special = |each: &Found| marks::special(each.flags);
        let (has_special, is_all) = (found.iter().any(is_special), found.iter().all(is_special));
        // In the body of one its name alone means that one.
        let is_c = self.facts.language == Language::C;
        if !is_c && found.len() > 1 && found.iter().all(|each| is_type(each.kind)) && (!has_special || ask.id.and_then(|id| self.given_to(id)).is_none()) {
            let own = self.class_around(ask, |own| found.iter().any(|each| each.symbol.file == self.file && each.symbol.stable == own.stable));
            if let Some(own) = own.and_then(|own| found.iter().find(|each| each.symbol == own)) {
                return Said::Here(self.found(own));
            }
        }
        let mut special: Vec<_> = found.iter().filter(|each| !is_all && is_special(each)).copied().collect();
        if !is_all {
            found.retain(|each| !is_special(each));
        }
        // The types of the arguments say which of them a call runs.
        let asked = ask.id.filter(|_| special.iter().any(is_function)).and_then(|id| self.cpp_special(id, &special));
        let has_special = has_special && asked.is_none();
        if let Some(asked) = asked {
            if asked.is_some() {
                found = special.iter().filter(|each| Some(each.ty) == asked).copied().collect();
            }
            special.clear();
        }
        // A macro that is given the name of a member does not declare one: `void run() KIT_LOCKS(mutex);`.
        let is_value = |each: &Found| each.kind == DeclKind::Variable && !marks::picky(each.flags);
        if class.is_some() && found.iter().any(is_value) {
            found.retain(|each| each.kind != DeclKind::Variable || is_value(each));
        }
        // The arms of an `#if` can each have a class of one name. In the body of one, its own members count.
        if let (Some(_), Some(id), true) = (class, ask.id, found.len() > 1) {
            let is_in = |span: Span, each: &Found| self.own_start(each).is_some_and(|start| span.start <= start && start < span.end);
            let mut around = self.facts.scopes_from(self.facts.uses[id].scope).filter(|(_, scope)| scope.kind == ScopeKind::Type);
            if let Some((_, own)) = around.find(|(_, scope)| found.iter().any(|each| marks::chosen(each.flags) && is_in(scope.span, each))) {
                found.retain(|each| marks::outside(each.flags) || is_in(own.span, each));
            }
        }
        // So can each have a body of one function. The use in one of them means the one beside it.
        let is_rival = |each: &Found| is_function(each) && marks::chosen(each.flags) && !marks::bodiless(each.flags) && each.symbol.file == self.file;
        if found.iter().filter(|each| is_rival(each)).count() > 1 {
            let here: Vec<_> = found.iter().filter(|each| is_rival(each) && self.is_under(ask, each)).copied().collect();
            found.retain(|each| !is_rival(each) || here.contains(each) || !here.iter().any(|own| is_one(own, each)));
        }
        // `struct row` is never the other name.
        let is_tag = ask.id.map(|id| &self.facts.uses[id]).is_some_and(|each| {
            let around = &self.facts.scopes[each.scope];
            around.kind == ScopeKind::Block && around.span == each.span
        });
        if is_tag && found.iter().any(|each| !each.flags.has(Flags::ALIAS)) {
            found.retain(|each| !each.flags.has(Flags::ALIAS));
        }
        // `typedef struct row { } row;`, but not one of another arm of an `#if`, which only C++ code can have, and not one
        // that the file does not see.
        let is_near = |each: &Found| (is_c || !marks::chosen(each.flags)) && self.cpp_sees(each.symbol.file);
        if found.iter().any(|each| each.flags.has(Flags::ALIAS) && is_near(each)) {
            found.retain(|each| each.flags.has(Flags::ALIAS) || !is_type(each.kind));
        }
        // What a module does not export, only its own files see.
        let is_kept = |each: &Found| each.flags.has(Flags::PRIVATE) && each.symbol.file != self.file && {
            let mut own = self.facts.imports.iter().filter(|(_, import)| import.kind == ImportKind::Around);
            !own.any(|(id, _)| self.cpp_include(Some(id), "") == ImportTarget::File(each.symbol.file))
        };
        found.retain(|each| !is_kept(each));
        let is_seen = |each: &Found| match class {
            Some(class) if !marks::outside(each.flags) => {
                each.symbol.file == class.file || more.iter().any(|other| other.symbol == each.symbol)
            }
            _ => self.cpp_sees(each.symbol.file),
        };
        let (mut seen, unseen): (Vec<_>, Vec<_>) = found.into_iter().partition(is_seen);
        // A program is made of many files that nobody includes. Only their functions can be meant elsewhere.
        let is_shown = |each: &&Found| {
            !marks::internal(each.flags) && (is_function(each) || !is_source(self.reader.path_of(each.symbol.file)))
        };
        // Only who imports a module knows its names. If several files declare the module, nothing says which one is meant.
        let module_of = |each: &Found| self.reader.package_of(each.symbol.file);
        let (of_modules, unseen): (Vec<_>, Vec<_>) = unseen.into_iter().partition(|each| module_of(each).is_some());
        if seen.is_empty() && unseen.is_empty() && !of_modules.is_empty() {
            let is_lost = |from: &str| of_modules.iter().any(|each| module_of(each) == Some(Name::new(from)));
            let is_wanted = self.facts.imports.iter().any(|(_, import)| is_lost(&import.from));
            return if is_wanted { Said::Missed(Reason::MissingModule) } else { Said::No };
        }
        if seen.is_empty() {
            // Another program can have a class of this name too. What that one has says nothing about this one.
            let has_body = class.and_then(|class| self.item_of(class)).is_some_and(|item| !marks::bodiless(item.flags));
            if has_body && unseen.iter().any(|each| !marks::outside(each.flags)) {
                return Said::No;
            }
            // A header can rely on what stands before it wherever it is included.
            let things = things(&unseen.iter().filter(is_shown).copied().collect::<Vec<_>>());
            let [only] = &things[..] else { return Said::No };
            return self.cpp_thing(only).map_or(Said::No, Said::Perhaps);
        }
        // The body in a file that nobody includes.
        let is_body = |each: &&Found| {
            let knows = |other: &&Found| self.cpp_included(each.symbol.file, |files| files.contains(&other.symbol.file));
            let mut own = seen.iter().filter(|other| is_one(other, each));
            !marks::bodiless(each.flags) && own.any(|other| marks::bodiless(other.flags) && knows(&other))
        };
        let bodies = things(&unseen.iter().filter(is_shown).filter(is_body).copied().collect::<Vec<_>>());
        // Two of one function belong to two programs.
        seen.extend(bodies.iter().filter(|bodies| bodies.len() == 1).flatten());
        let mut things = things(&seen);
        // A function or a value that only stands further down is not known here yet, so a header that nobody has read can
        // have it. A type can be mentioned before: `struct row *next;`.
        let mut is_late = false;
        if let (Some(id), None) = (ask.id, class) {
            let at = self.facts.uses[id].span.start;
            let is_before = |each: &Found| self.own_start(each).is_none_or(|start| start <= at);
            let has_before = things.iter().flatten().any(is_before);
            is_late = !has_before && !things.iter().flatten().any(|each| is_type(each.kind));
            if has_before {
                things.retain(|thing| thing.iter().any(is_before));
            }
        }
        // A friend that nobody declares beside the class.
        let is_hidden = more.is_empty() && near.is_empty() && things.iter().any(|thing| thing.iter().all(|each| marks::friend(each.flags)));
        let mut is_odd = is_hidden || is_late || is_open || is_all || has_special && (special.iter().any(is_function) || !self.is_dependent(ask));
        if let Usage::Call(Some(count)) = ask.usage {
            let takes = |each: &Found| {
                let item = self.item_of(each.symbol);
                item.is_some_and(|item| item.signature.is_none_or(|own| item.place.signature(own).takes(count)))
            };
            if things.iter().any(|thing| thing.iter().any(takes)) {
                things.retain(|thing| thing.iter().any(takes));
            } else {
                is_odd = true;
            }
        }
        // The arguments say which one it is.
        // How many of them `args...` are nobody knows.
        if let (Some(id), Usage::Call(Some(_)), 2..MAX_NAMESAKES) = (ask.id, ask.usage, things.len()) {
            let items: Vec<_> = things.iter().filter_map(|thing| self.item_of(thing[0].symbol)).collect();
            let is_call = items.len() == things.len() && items.iter().all(|item| item.kind == DeclKind::Function);
            match self.cpp_chosen(id, &items) {
                Choice::Certain(at) if is_call => things = vec![things.swap_remove(at)],
                Choice::Likely(at) if is_call && self.reader.is_trusting => things = vec![things.swap_remove(at)],
                Choice::Open if self.reader.is_trusting => return Said::Unread(Reason::SeveralMembers),
                _ => {}
            }
        }
        match &things[..] {
            // One of the templates for certain arguments can be meant as well.
            [only] if has_special && is_odd && !self.reader.is_trusting && !special.is_empty() => {
                let all = only.iter().take(1).chain(special.iter().filter(|each| self.cpp_sees(each.symbol.file)));
                Said::Here(self.at_most(all.map(|each| each.symbol), Reason::SeveralMembers))
            }
            // Something that nobody has read can have the name too, the call cannot mean it, or the arguments ask for another
            // template.
            [only] if is_odd => self.cpp_thing(only).map_or(Said::No, Said::Perhaps),
            // A class with a body in each arm of an `#if`.
            [only] if only.iter().filter(|each| is_type(each.kind) && marks::chosen(each.flags) && !marks::bodiless(each.flags)).count() > 1 => {
                self.cpp_thing(only).map_or(Said::No, Said::Here)
            }
            // What nobody here has a body for can come from a library, and so can what stands in another arm of an `#if`.
            [only] if only.iter().all(|each| self.is_elsewhere(ask, each, class)) => {
                self.cpp_thing(only).map_or(Said::No, Said::Perhaps)
            }
            [only] => self.cpp_thing(only).map_or(Said::No, Said::Here),
            [first, ..] if self.reader.is_trusting => self.cpp_thing(first).map_or(Said::No, Said::Here),
            all => Said::Here(self.at_most(all.iter().map(|thing| thing[0].symbol), Reason::SeveralMembers)),
        }
    }

    /// Whether a use stands in the block that only says that there is such a thing.
    fn is_in_block(&self, ask: &Ask, each: &Found) -> bool {
        let Some((id, start)) = ask.id.zip(self.own_start(each)) else { return false };
        let holds = |scope: &Scope| scope.span.start <= start && start < scope.span.end;
        let Some((block, _)) = self.facts.scopes_from(self.facts.uses[id].scope).find(|(_, scope)| holds(scope)) else { return false };
        let own = self.facts.decl_with_stable(each.symbol.stable);
        // Another block inside of it can hold the declaration. Its own head does as well.
        let mut inside = self.facts.scopes.as_slice()[block.index() + 1..].iter().take_while(|scope| scope.span.start <= start);
        self.facts.scopes[block].decl == own || !inside.any(|scope| holds(scope) && scope.decl != own)
    }

    /// Where a declaration of this file stands.
    fn own_start(&self, found: &Found) -> Option<u32> {
        let own = Some(found.symbol.stable).filter(|_| found.symbol.file == self.file)?;
        Some(self.facts.decls[self.facts.decl_with_stable(own)?].span.start)
    }

    /// What the name of a template is given in `<>`.
    pub(super) fn given_to(&self, id: UseId) -> Option<List> {
        let given = self.memory.cpp.given.get_or_init(|| {
            let given = self.facts.terms.iter().filter_map(|(_, term)| match term {
                Term::Applied { base, args } => name_in(self.facts, *base).map(|id| (id, *args)),
                _ => None,
            });
            given.collect()
        });
        given.get(&id).copied()
    }

    /// Whether what a template is given depends on the parameters of another one, or whether nothing is given.
    fn is_dependent(&self, ask: &Ask) -> bool {
        let is_parameter = |arg: &TermId| matches!(self.eval_value(self.own(*arg)), Ty::Parameter { .. });
        ask.id.and_then(|id| self.given_to(id)).is_none_or(|args| self.facts.list(args).iter().any(is_parameter))
    }

    /// Whether a declaration only says that something else has the thing, or stands where few builds read it.
    fn is_elsewhere(&self, ask: &Ask, found: &Found, class: Option<Symbol>) -> bool {
        // Behind a dot nothing else has the name, also if some builds leave the member out.
        let is_behind_dot = ask.id.is_some_and(|id| matches!(self.facts.uses[id].place, Place::Member(_))) && found.flags.has(Flags::MEMBER);
        if is_behind_dot && !is_type(found.kind) && !marks::picky(found.flags) {
            return false;
        }
        let is_in_arm = marks::unusual(found.flags) || marks::chosen(found.flags);
        marks::picky(found.flags) || is_in_arm && !self.is_inside(ask, found) && !self.is_needed(ask, found, class)
    }

    /// Whether the code that asks is only there if the declaration is: `int Box::fill() {}` needs the class, and whoever
    /// finds a member by its name alone stands in a class that has it.
    fn is_needed(&self, ask: &Ask, found: &Found, class: Option<Symbol>) -> bool {
        let Some(id) = ask.id else { return false };
        if is_type(found.kind) {
            let mut behind = self.facts.uses.as_slice()[id.index()..].iter().skip_while(|each| each.usage == Usage::Qualifier);
            let is_head = |each: &Use| matches!(each.place, Place::Declaration(decl) if marks::outside(self.facts.decls[decl].flags));
            return self.facts.uses[id].usage == Usage::Qualifier && behind.next().is_some_and(is_head);
        }
        let arm = |symbol: Symbol| self.item_of(symbol).map(|item| item.conditions());
        class.is_some_and(|class| arm(class) == arm(found.symbol) && self.has_one_body(class))
    }

    /// Whether no build has another class in the place of this one.
    fn has_one_body(&self, class: Symbol) -> bool {
        let Some(item) = self.item_of(class) else { return false };
        let (all, _) = self.cpp_found(ThingKey::new(self.unit, class.file, of_values(item.container)), Meaning::TYPE, item.name);
        let is_body = |each: &&Found| is_type(each.kind) && !marks::bodiless(each.flags) && self.cpp_sees(each.symbol.file);
        all.found.iter().filter(is_body).count() == 1
    }

    /// Whether a use stands in the arm of an `#if` that a declaration of the same file stands in, something in there, or
    /// another arm with the same condition.
    fn is_inside(&self, ask: &Ask, found: &Found) -> bool {
        let start = ask.id.map(|id| self.facts.uses[id].span.start);
        let own = self.own_start(found).and_then(|_| self.facts.decl_with_stable(found.symbol.stable));
        own.zip(start).is_some_and(|(own, start)| start < self.facts.decls[own].visible_from) || self.is_under(ask, found)
    }

    /// Whether the conditions around a declaration of the file hold at the place that asks as well.
    fn is_under(&self, ask: &Ask, found: &Found) -> bool {
        let own = Some(found.symbol.stable).filter(|_| found.symbol.file == self.file);
        let own = own.and_then(|own| self.facts.decl_with_stable(own)).zip(ask.id);
        own.is_some_and(|(own, id)| {
            let (own, each) = (&self.facts.decls[own], &self.facts.uses[id]);
            let around = self.facts.conditions_at((each.scope, each.span.start));
            let needed = self.facts.conditions_at((own.scope, own.span.start));
            !needed.is_empty() && needed.iter().all(|condition| around.contains(condition))
        })
    }

    /// What the declarations of one thing stand for: the body first, if there is only one.
    fn cpp_thing(&self, all: &[Found]) -> Option<Resolution> {
        if let [only] = all {
            return Some(self.found(only));
        }
        // `const int Box::size;` in an arm of an `#if`, beside the declaration that all builds have.
        let is_plain = all.iter().any(|each| !marks::chosen(each.flags));
        let is_body = |each: &&Found| !marks::bodiless(each.flags) && (each.kind != DeclKind::Variable || !is_plain || !marks::chosen(each.flags));
        let bodies: Vec<_> = all.iter().filter(is_body).collect();
        let is_rival = bodies.len() > 1 && bodies.iter().all(|each| marks::chosen(each.flags));
        // A prototype that all builds have says that it is one function, whichever body a build has.
        if let Some(plain) = all.iter().find(|each| is_rival && is_function(each) && !marks::chosen(each.flags)) {
            let each = std::iter::once(plain).chain(bodies).map(|each| Target::Declaration(each.symbol));
            return self.joined(each, None, true);
        }
        if is_rival {
            let usual = bodies.iter().find(|each| !marks::unusual(each.flags)).unwrap_or(&bodies[0]);
            if self.reader.is_trusting {
                return Some(self.found(usual));
            }
            let others = bodies.iter().filter(|each| each.symbol != usual.symbol);
            let targets = std::iter::once(usual).chain(others).map(|each| Target::Declaration(each.symbol)).collect();
            let rest = Some(Resolution::Ambiguous(Reason::BuildVariants));
            return Some(Resolution::OneOf(self.set(Set { targets, rest, is_one: is_type(usual.kind) })));
        }
        // Two of them cannot stand beside each other, so one is in a namespace that a macro opens.
        let is_apart = bodies.iter().any(|each| each.symbol.file != bodies[0].symbol.file);
        let is_of_module = || bodies.iter().any(|each| self.reader.package_of(each.symbol.file).is_some());
        if is_apart && (!bodies.iter().any(|each| is_function(each)) || is_of_module()) {
            let own = bodies.iter().find(|each| each.symbol.file == self.file);
            return Some(match own {
                Some(own) => self.found(own),
                None if self.reader.is_trusting => self.found(bodies[0]),
                None => self.at_most(bodies.iter().map(|each| each.symbol), Reason::SeveralMembers),
            });
        }
        let others = all.iter().filter(|each| !is_body(each));
        let each = bodies.iter().copied().chain(others).map(|each| Target::Declaration(each.symbol));
        self.joined(each, None, true)
    }

    /// Whether the first name in `kit::inner` is the one that is asked for.
    fn starts_with(&self, ask: &Ask, mut of: Written<'g>) -> bool {
        while let Term::Name(id) = of.term() {
            match of.name(id).of {
                Some(before) => of = of.at(before),
                None => return of.file() == self.file && Some(id) == ask.id,
            }
        }
        false
    }

    pub(super) fn cpp_sources_of(&self, key: ThingKey) -> Rc<Sources> {
        self.cpp_sources(&Ask { file: self.file, id: None, name: Name::new(""), usage: Usage::Read, scope: None }, key)
    }

    fn cpp_sources(&self, ask: &Ask, key: ThingKey) -> Rc<Sources> {
        if let Some(known) = self.memory.cpp.sources.borrow().get(&key) {
            return known.clone();
        }
        // The name in a `using namespace` asks for this as well. It sees what those before it open, and not its own.
        let keep = |found: &Sources| self.memory.cpp.sources.borrow_mut().insert(key, Rc::new(found.clone()));
        let (mut found, mut known, mut is_whole) = (Sources::default(), HashedSet::from_iter([key]), true);
        keep(&found);
        let mut open = VecDeque::from([(key, None)]);
        while let Some((at, around)) = open.pop_front() {
            for base in self.bases(at).into_iter().filter(|base| self.cpp_sees(base.written.file())) {
                if self.starts_with(ask, base.written) {
                    is_whole = false;
                    continue;
                }
                let is_open = |of: Written<'g>| {
                    let is_given = |arg: Written<'g>| matches!(self.eval_value(arg), Ty::Parameter { .. });
                    matches!(of.term(), Term::Applied { args, .. } if of.list(args).any(is_given))
                };
                // What one opens that is opened itself counts from there on.
                let start = around.unwrap_or_else(|| self.start_of(base.written));
                if base.kind == BaseKind::Forwards {
                    let Term::Name(id) = base.written.term() else { continue };
                    let NameShape { name, of: Some(of), .. } = base.written.name(id) else { continue };
                    let holder = self.eval_value(base.written.at(of)).unapplied();
                    let is_space = matches!(holder, Ty::Named { kind: DeclKind::Namespace, .. });
                    if matches!(holder, Ty::Outside(_)) {
                        found.taken.push(name);
                    }
                    if let Some((holder, class)) = holder.thing() {
                        found.dependent.extend(is_open(base.written.at(of)).then_some(values(holder)));
                        found.given.push((name, values(holder), class.filter(|_| !is_space), start));
                    } else if !matches!(holder, Ty::Outside(_)) {
                        found.lost.push(name);
                    }
                    continue;
                }
                let space = self.eval_value(base.written).unapplied();
                let holder = |symbol: &Symbol| self.item_of(*symbol).map(|item| ThingKey::new(self.unit, self.file, of_values(item.container)));
                let is_inside = key == self.cpp_top() || !matches!(&space, Ty::Named { symbol, .. } if holder(symbol) != Some(key));
                match space {
                    Ty::Named { key, kind: DeclKind::Namespace, .. } | Ty::Inline(key, None) => {
                        if known.insert(values(key)) {
                            found.inside.extend(is_inside.then_some(values(key)));
                            found.spaces.push((values(key), start));
                            open.push_back((values(key), Some(start)));
                            keep(&found);
                        }
                    }
                    Ty::Named { key, symbol, .. } | Ty::Inline(key, Some(symbol)) => {
                        found.above.push((values(key), symbol));
                        found.dependent.extend(is_open(base.written).then_some(values(key)));
                    }
                    // `using namespace std;` in a block hides nothing that stands outside of it.
                    Ty::Outside(_) => found.is_outside |= base.kind != BaseKind::Embeds,
                    Ty::Parameter { .. } => found.is_dependent = true,
                    _ => found.is_unknown = true,
                }
            }
        }
        keep(&found);
        if !is_whole {
            self.memory.cpp.sources.borrow_mut().remove(&key);
        }
        Rc::new(found)
    }

    /// The macro that a name stands for, and whether nothing else can. `is_only` says that nothing but a macro can stand
    /// there.
    fn cpp_macro(&self, ask: &Ask, is_only: bool) -> Option<(Resolution, bool)> {
        let is_here = |each: &Found| each.symbol.file == self.file;
        let key = ThingKey::new(self.unit, self.file, MACROS);
        let mut found = self.reader.members(key, Meaning::VALUE, ask.name).found;
        if found.is_empty() {
            return None;
        }
        let at = ask.id.map(|id| &self.facts.uses[id]).filter(|each| !each.is_unplaced()).map_or(u32::MAX, |each| each.span.start);
        let own = |each: &Found| self.own_start(each);
        // Without brackets behind it, the name of a macro with parameters is something else.
        let is_used = |each: &Found| is_only || !is_function(each) || matches!(ask.usage, Usage::Call(_) | Usage::Perhaps);
        let until = |each: &Found| self.facts.decl_with_stable(each.symbol.stable).map(|own| self.facts.decls[own].visible_from);
        // A macro can still use others that the text takes back further down.
        let is_over = |each: &Found| {
            marks::undone(each.flags) && (own(each).is_none() || at != u32::MAX && until(each).is_some_and(|until| until <= at))
        };
        let is_before = |each: &Found| match each.symbol.file {
            file if file == self.file => own(each).is_none_or(|start| start < at),
            file => self.cpp_start(file).is_none_or(|start| start < at),
        };
        // `#ifndef KIT_SIZE` in front of the definitions, if no other file has one.
        let is_asked = is_only && found.iter().all(is_here);
        let ahead: Vec<_> = found.iter().filter(|each| is_asked && own(each).is_some_and(|start| start > at)).copied().collect();
        found.retain(|each| is_used(each) && self.cpp_sees(each.symbol.file) && is_before(each) && !is_over(each));
        if let Some(next) = ahead.iter().min_by_key(|each| own(each)).filter(|_| found.is_empty()) {
            let run: Vec<_> = ahead.iter().filter(|each| is_one_macro((each.flags, until(each)), (next.flags, until(next)))).copied().collect();
            return Some((self.cpp_of_arms(&run).unwrap_or(Resolution::Target(next.symbol)), true));
        }
        // The last definition in the file itself takes the place of all before it, up to the end of its arm of an `#if`.
        let last = found.iter().filter(|each| is_here(each)).max_by_key(|each| own(each)).copied();
        let is_in_arm = |last: &Found| !marks::undone(last.flags) || !marks::chosen(last.flags) || self.is_under(ask, last);
        if let Some(last) = last.filter(|last| until(last).is_some_and(|until| until > at) && is_in_arm(last)) {
            return Some((Resolution::Target(last.symbol), true));
        }
        let is_macro_like = |ask: &Ask| ask.id.is_some_and(|id| is_loud(self.facts.text(self.facts.uses[id].name)));
        let is_sure = is_only || is_macro_like(ask) || found.iter().any(|each| !marks::chosen(each.flags));
        if let Some(all) = self.cpp_of_arms(&found).filter(|_| is_sure) {
            return Some((all, true));
        }
        match found[..] {
            [] => None,
            [only] if !is_only && marks::unusual(only.flags) && !self.reader.is_trusting => {
                Some((self.at_most([only.symbol].into_iter(), Reason::BuildVariants), true))
            }
            // `#ifndef isnan`: then a library has it.
            [only] if !is_only && marks::chosen(only.flags) && !is_macro_like(ask) => {
                Some((self.perhaps(Resolution::Target(only.symbol)), true))
            }
            [only] => Some((Resolution::Target(only.symbol), is_only || !marks::chosen(only.flags))),
            _ if self.reader.is_trusting => {
                let usual = found.iter().find(|each| !marks::unusual(each.flags)).unwrap_or(&found[0]);
                Some((Resolution::Target(usual.symbol), true))
            }
            _ => Some((self.at_most(found.iter().map(|each| each.symbol), Reason::BuildVariants), true)),
        }
    }

    /// The definitions of a macro of which each build reads one, first that of the usual build.
    fn cpp_of_arms(&self, all: &[Found]) -> Option<Resolution> {
        let is_one = |each: &Found| each.flags.has(Flags::VARIANT) && each.symbol.file == all[0].symbol.file;
        if all.len() < 2 || !all.iter().all(is_one) {
            return None;
        }
        let usual = usual_arm(all.iter().map(|each| each.flags));
        if self.reader.is_trusting {
            return Some(Resolution::Target(all[usual].symbol));
        }
        let others = all.iter().enumerate().filter(|(at, _)| *at != usual).map(|(_, each)| each);
        let targets = std::iter::once(&all[usual]).chain(others).map(|each| Target::Declaration(each.symbol)).collect();
        Some(Resolution::Several(self.set(Set { targets, rest: None, is_one: true })))
    }

    /// Whether a use certainly means what a reader is shown for it. Of the definitions of a macro in the arms of an `#if`,
    /// the text seldom says which one the usual build has, and `#ifndef KIT_SIZE` can ask for one from outside.
    pub(crate) fn cpp_is_decided(&self, id: UseId, shown: Target) -> bool {
        let Some(item) = self.item_behind(shown.into()).filter(|item| item.container == MACROS) else { return true };
        let macros = ThingKey::new(self.unit, self.file, MACROS);
        let all = self.reader.members(macros, Meaning::VALUE, item.name).found;
        let Some(own) = all.iter().find(|each| Target::Declaration(each.symbol) == shown) else { return true };
        let each = &self.facts.uses[id];
        if self.own_start(own).is_some_and(|start| start > each.span.start) {
            return false;
        }
        if !item.flags.has(Flags::VARIANT) {
            return true;
        }
        // The grammar can take the call of a macro for a type.
        let ask = Ask { file: self.file, id: Some(id), name: self.name_of(id), usage: Usage::Call(None), scope: None };
        let Some((Resolution::Several(set), _)) = self.cpp_macro(&ask, matches!(each.place, Place::Member(_))) else { return true };
        let targets = &self.sets.borrow()[set as usize].targets;
        let flags = targets.iter().filter_map(|target| all.iter().find(|each| Target::Declaration(each.symbol) == *target)).map(|each| each.flags);
        let mut usual = flags.filter(|flags| !marks::unusual(*flags));
        usual.next().is_some_and(|first| !marks::chosen(first) || marks::fixed(first) && usual.next().is_none())
    }

    /// What the name of a declaration means, which can be a macro.
    fn cpp_declared(&self, id: UseId, decl: DeclId, found: Resolution) -> Resolution {
        let own = &self.facts.decls[decl];
        // The parameters of a macro stand in a scope that nothing opens.
        let around = self.facts.scopes[own.scope].parent.map(|around| &self.facts.scopes[around]);
        let is_of_macro = around.is_some_and(|around| around.kind == ScopeKind::Namespace && around.opening.is_none());
        if own.container == MACROS || is_of_macro {
            return found;
        }
        let name = self.name_of(id);
        let ask = |usage| Ask { file: self.file, id: Some(id), name, usage, scope: None };
        let is_call = own.kind == DeclKind::Function || marks::called(own.flags);
        if let Some((own, true)) = self.cpp_macro(&ask(if is_call { Usage::Call(None) } else { Usage::Read }), false) {
            return own;
        }
        // The first part of the namespace is one of a library, or stands in a macro.
        let is_open = own.kind == DeclKind::Namespace && (name == Name::new("std") || self.is_opened_by_macro(name));
        if is_open { self.perhaps(found) } else { found }
    }

    /// Whether a macro puts something in front of what it is given at a place, or makes a longer word of it, by itself or
    /// with another macro.
    fn is_joining(&self, id: Option<UseId>, name: Name, nth: usize) -> bool {
        if let Some(known) = self.memory.cpp.joining.borrow().get(&(name, nth)) {
            return *known;
        }
        self.memory.cpp.joining.borrow_mut().insert((name, nth), false);
        let ask = Ask { file: self.file, id, name, usage: Usage::Call(None), scope: None };
        let found = self.cpp_macro(&ask, false).map(|(found, _)| self.parted([self.as_shared(found)].into_iter()).0).unwrap_or_default();
        let joins = |term: Written<'g>| match term.term() {
            // It can also make a string of it, which means nothing here.
            Term::OneOf(others) => term.list(others).any(|other| {
                let Term::Element { of, part: Part::Nth(nth) } = other.term() else { return false };
                let Term::Name(id) = other.at(of).term() else { return false };
                self.bounded(true, || self.is_joining(None, other.name(id).name, nth as usize))
            }),
            Term::Literal(_) => true,
            _ => false,
        };
        let is_it = found.into_iter().filter_map(|target| self.item_behind(target.into())).any(|item| {
            let mut params: Vec<_> = item.signature.into_iter().flat_map(|own| item.place.list(item.place.signature(own).params)).collect();
            // `...` takes all that is left.
            let last = params.pop();
            params.get(nth).copied().or(last).is_some_and(joins)
        });
        self.memory.cpp.joining.borrow_mut().insert((name, nth), is_it);
        is_it
    }

    /// What a macro gets to put something in front of: `KIT_CALL(size())` for `::size()`.
    fn cpp_joined(&self) -> HashedSet<UseId> {
        let callee = |term| name_in(self.facts, term);
        // `::KIT_CALL(size())` is `::size()` as well.
        let is_it = |id: UseId, nth| {
            let each = &self.facts.uses[id];
            matches!(each.place, Place::Member(_)) || self.is_joining(Some(id), self.name_of(id), nth)
        };
        let calls = self.cpp_calls().iter().filter(|(id, _)| is_loud(self.facts.text(self.facts.uses[**id].name)));
        let given = calls.flat_map(|(id, args)| self.facts.list(*args).iter().enumerate().filter(|(nth, _)| is_it(*id, *nth)));
        given.filter_map(|(_, arg)| if let Term::Call { callee: of, .. } = self.facts.terms[*arg] { callee(of) } else { callee(*arg) }).collect()
    }

    /// What a name means after the preprocessor has read it.
    pub(crate) fn cpp_picked(&self, id: UseId, found: Resolution) -> Resolution {
        if let Place::Declaration(decl) = self.facts.uses[id].place {
            return self.cpp_declared(id, decl, found);
        }
        if !self.reader.is_trusting && self.memory.cpp.joined.get_or_init(|| self.cpp_joined()).contains(&id) {
            return Resolution::Unresolved(Reason::Unsupported);
        }
        let ask = Ask { file: self.file, id: Some(id), name: self.name_of(id), usage: self.facts.uses[id].usage, scope: None };
        let found = if self.is_bare(&ask) { self.cpp_beside(&ask, found) } else { found };
        let is_rare = |each: Target| self.item_behind(each.into()).is_some_and(|item| marks::unusual(item.flags));
        match self.cpp_macro(&ask, false) {
            // No type has the name, so it is a value: `first<kit::size>()`. Or it is the macro in a place where the grammar
            // has lost the brackets.
            None if ask.usage == Usage::Type && matches!(found, Resolution::External | Resolution::Unresolved(Reason::NoSuchMember)) => {
                let value = Ask { usage: Usage::Read, ..ask };
                let own = self.cpp_macro(&Ask { usage: Usage::Call(None), ..ask }, false);
                match (own, self.facts.uses[id].place) {
                    (Some((own, _)), _) => self.perhaps(own),
                    (None, Place::Member(of)) => self.answer(self.cpp_has(&value, &self.eval_value(self.own(of))), found),
                    _ => found,
                }
            }
            // A constructor of what the other name stands for, if that is a class of the project: `Bytes(3)`.
            None if matches!(ask.usage, Usage::Call(_))
                && self.item_behind(found).is_some_and(|item| item.flags.has(Flags::ALIAS))
                && !matches!(self.type_of(found).value().unapplied(), Ty::Plain | Ty::Outside(_)) =>
            {
                self.perhaps(found)
            }
            // The place says nothing about the word, or nobody could read a `#define` for it.
            None if ask.usage == Usage::Perhaps || self.is_left_open(Key::Name(self.unit, Meaning::VALUE, ask.name)) => {
                match self.cpp_in_arm(id, found) {
                    Resolution::Local(_) if !self.reader.is_trusting => Resolution::Unresolved(Reason::Unsupported),
                    found => self.perhaps(found),
                }
            }
            None => self.cpp_in_arm(id, found),
            // Some builds have no such macro, and there the name is what it is without. Only few builds have some of that.
            Some((own, false)) if found.is_found() && !self.reader.is_trusting && !self.sets_of(found).into_iter().all(is_rare) => {
                let targets = self.parted([own, self.as_shared(found)].into_iter()).0;
                let rest = Some(Resolution::Ambiguous(Reason::BuildVariants));
                Resolution::OneOf(self.set(Set { targets: targets.into(), rest, is_one: false }))
            }
            Some((own, _)) => own,
        }
    }

    /// What a name means that several arms of an `#if` around it declare in one function: the one in its own arm.
    fn cpp_in_arm(&self, id: UseId, found: Resolution) -> Resolution {
        let each = &self.facts.uses[id];
        let own: Vec<_> = match each.lexical {
            Lexical::Local(own) if self.facts.decls[own].flags.has(Flags::VARIANT) => vec![own],
            Lexical::Among(among) => {
                let binders = self.facts.among[among].each.iter();
                binders.filter_map(|each| if let Binder::Decl(own) = each { Some(*own) } else { None }).collect()
            }
            _ => return found,
        };
        let here = self.facts.conditions_at((each.scope, each.span.start));
        let condition = |own: DeclId| self.facts.conditions_at(self.facts.place_of(Binder::Decl(own))).first().copied();
        if let Some(own) = own.iter().find(|own| condition(**own).is_none_or(|own| here.contains(&own))) {
            return self.declared(*own);
        }
        let usual = own.iter().find(|own| !marks::unusual(self.facts.decls[**own].flags)).or(own.first());
        match usual {
            Some(usual) if self.reader.is_trusting => self.declared(*usual),
            _ => {
                let symbols = own.iter().map(|own| Symbol { file: self.file, stable: self.facts.decls[*own].stable });
                self.at_most(symbols, Reason::BuildVariants)
            }
        }
    }

    /// The field that the key in a literal sets: `{ .size = 3 }`.
    pub(crate) fn cpp_key(&self, id: UseId, name: Name, of: TermId) -> Resolution {
        let ask = Ask { file: self.file, id: Some(id), name, usage: self.facts.uses[id].usage, scope: None };
        let said = self.cpp_has(&ask, &self.eval_value(self.own(of)));
        self.answer(said, self.rules.undeclared.behind_dot)
    }
}

/// Whether two declarations of a name in one place are one thing. In C the parameters do not tell functions apart.
fn is_one(one: &Found, other: &Found) -> bool {
    one.ty == other.ty || is_function(one) && is_function(other) && (marks::plain(one.flags) || marks::plain(other.flags))
}

/// Which of the definitions in the arms of an `#if` the usual build reads, as far as the text says so.
pub(crate) fn usual_arm(mut all: impl Iterator<Item = Properties>) -> usize {
    all.position(|flags| !marks::unusual(flags)).unwrap_or_default()
}

/// Whether two definitions of a macro in one file, each with the place up to which it counts, are one thing.
pub(crate) fn is_one_macro((one, until): (Properties, Option<u32>), (other, end): (Properties, Option<u32>)) -> bool {
    let is_undone = marks::undone(one);
    one.has(Flags::VARIANT) && other.has(Flags::VARIANT) && is_undone == marks::undone(other) && (!is_undone || until == end)
}

/// Whether only a block says that there is such a thing. See [`marks::FRIEND`].
pub(super) fn is_of_block(flags: Properties) -> bool {
    marks::friend(flags) && flags.has(Flags::OUTLINE_HIDDEN)
}

/// The declarations of each thing among some of one name, which can be thousands.
fn things(all: &[Found]) -> Vec<Vec<Found>> {
    let is_plain = all.iter().any(|each| is_function(each) && marks::plain(each.flags));
    let (mut things, mut known) = (Vec::<Vec<Found>>::new(), HashedMap::default());
    for each in all {
        let key = if is_plain && is_function(each) { None } else { Some(each.ty) };
        let at = *known.entry(key).or_insert(things.len());
        if at == things.len() {
            things.push(Vec::new());
        }
        things[at].push(*each);
    }
    things
}
