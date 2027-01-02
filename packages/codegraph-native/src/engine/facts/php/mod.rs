//! Reads PHP. What a name means is mostly said by its own file (`names`), and so is which variable it is (`slots`).
//!
//! A value has a type if one is written: of a parameter, a property or a result. What an assignment or a test says about a
//! variable only helps a reader, because nobody follows what else can happen to it ([`Details::hints`]).

pub(crate) mod names;
mod slots;
mod values;

use std::ops::Range;

use tree_sitter::Node;

pub(crate) use names::Room;
use names::{keyword, quoted, Space, Taken};
pub(crate) use slots::is_given;
use slots::{in_braces, plain, text_in, Slots};

use super::flags::php as marks;
use super::lowering::Lowering;
use super::*;
use crate::engine::name::{HashedMap, HashedSet};

/// The container of what stands at the top of a file. Two files never have parts of one thing, so a class has its members
/// for itself also where another file declares one of the same name.
const TOP: TypePath = OWN_FILE;

/// The value of an argument without a label.
fn unnamed(argument: Node) -> Option<Node> {
    first_part(argument).filter(|_| argument.child_by_field_name("name").is_none())
}

/// No project has more folders in each other than this.
const MOST_STEPS: usize = 64;

pub(crate) const NOT_NAMES: &[&str] = &[
    "*_modifier", "text", "php_tag", "php_end_tag", "string_content", "escape_sequence", "heredoc_start", "heredoc_end",
    "nowdoc_string", "integer", "float", "boolean", "null", "primitive_type", "bottom_type", "cast_type", "operation",
    "variadic_placeholder",
];

/// Variables are one token with their sign, also in `"${name}"`, and so are `self` and a text without holes.
pub(crate) fn token(node: Node, _: &str) -> Option<Range<usize>> {
    match node.kind() {
        "variable_name" | "relative_scope" => Some(node.byte_range()),
        "dynamic_variable_name" => in_braces(node).map(|_| node.byte_range()),
        _ => content(node),
    }
}

/// What stands between the quotes of a string, if it is only text.
fn content(node: Node) -> Option<Range<usize>> {
    let is_text = |piece: Node| matches!(piece.kind(), "string_content" | "escape_sequence" | "nowdoc_string");
    let (first, last) = (first_part(node)?, parts(node).last()?);
    parts(node).all(is_text).then(|| first.start_byte()..last.end_byte())
}

/// What the word at a token is, as far as its place says it. A text that cannot be a name is none.
pub(crate) fn roles<'t>(node: Node<'t>, around: &mut dyn Iterator<Item = Node<'t>>, source: &str) -> Option<Roles> {
    match node.kind() {
        // The parameter declares a property as well.
        "variable_name" if around.next().is_some_and(|of| of.kind() == "property_promotion_parameter") => {
            Some(Roles::VALUE | Roles::DECLARES)
        }
        "string" | "encapsed_string" | "heredoc_body" | "nowdoc_body" | "shell_command_expression" => {
            let text = source[content(node)?].replace("\\\\", "\\");
            (!quoted(&text).is_empty()).then_some(Roles::ANY)
        }
        _ => Some(Roles::ANY),
    }
}

/// The words of a text that the parser gave up, each with the last part of a longer name.
pub(crate) fn skim(source: &str, b: &mut Builder) {
    for (at, _) in source.match_indices('\\') {
        let is_part = |each: char| each == '_' || each.is_alphanumeric();
        let rest = &source[at + 1..];
        let end = rest.find(|each| !is_part(each)).unwrap_or(rest.len());
        if end > 0 {
            let name = b.name(&rest[..end].to_ascii_lowercase());
            let span = b.byte_span(&(at + 1..at + 1 + end));
            b.push_use(name, span, Place::Unplaced, Usage::Read);
        }
    }
}

/// The room of a declaration of the file.
pub(crate) fn room_of(facts: &FileFacts, decl: &Decl) -> Room {
    match decl.kind {
        DeclKind::Namespace => Room::Namespace,
        DeclKind::Function => Room::Function,
        DeclKind::Variable if facts.text(decl.name).starts_with('$') => Room::Variable,
        DeclKind::Variable => Room::Constant,
        _ => Room::Type,
    }
}

/// The key that a declaration of the file would have with another name.
pub(crate) fn known_as(facts: &FileFacts, id: DeclId, text: &str) -> Option<String> {
    let decl = &facts.decls[id];
    let room = room_of(facts, decl);
    if decl.flags.has(Flags::MEMBER) || room == Room::Variable {
        return Some(room.member(text));
    }
    if decl.flags.has(Flags::ALIAS) {
        return Some(text.to_ascii_lowercase());
    }
    Some(room.full(&match space_of(facts, decl.scope) {
        "" => text.to_string(),
        space => format!("{space}\\{text}"),
    }))
}

/// The name of the namespace around a scope, and nothing for the global one.
pub(crate) fn space_of(facts: &FileFacts, scope: ScopeId) -> &str {
    let around = facts.scopes_from(scope).filter(|(_, each)| each.kind == ScopeKind::Module);
    let space = around.filter_map(|(_, each)| each.decl).next();
    let name = space.and_then(|space| facts.also.iter().find(|(decl, _)| *decl == space));
    name.map_or("", |(_, name)| facts.text(*name))
}

pub(crate) fn lower(root: Node, b: &mut Builder) {
    let mut php = Php {
        section: b.scope(),
        b,
        space: Space::default(),
        classes: Vec::new(),
        frames: Vec::new(),
        guards: Vec::new(),
        active: Vec::new(),
        tested: None,
        known: HashedMap::default(),
        spaces: HashedMap::default(),
    };
    php.file(root);
    let spaces = std::mem::take(&mut php.spaces);
    for (import, _) in spaces.into_iter().filter(|(_, is_space)| *is_space) {
        // The clause names a namespace, and the file needs the classes behind it.
        php.b.facts.imports[import].kind = ImportKind::Around;
    }
    let found = std::mem::take(&mut php.known);
    php.sought(found);
    php.beside();
}

/// The class that code stands in.
struct Class {
    decl: Option<DeclId>,
    path: TypePath,
    scope: ScopeId,
    /// The key of its own name, and the one of the class it extends.
    key: Option<String>,
    base: Option<String>,
}

/// The code of a function, or what stands outside of all of them, with the variables that it has for itself.
struct Frame<'s> {
    scope: ScopeId,
    slots: Slots<'s>,
    decls: HashedMap<&'s str, (DeclId, usize)>,
    /// The ones that a closure takes along. An arrow function takes whatever it does not have.
    taken: HashedSet<&'s str>,
    takes_all: bool,
    is_file: bool,
    /// The class of `$this`.
    this: Option<TypePath>,
    /// The variables whose type nobody knows at some place.
    untyped: HashedMap<DeclId, DeclId>,
    /// The call that gets the variable at a place, and as which argument.
    handed: HashedMap<usize, (TermId, u32)>,
    open: Vec<Open<'s>>,
}

/// A use of a variable before all declarations of the function are known.
struct Open<'s> {
    id: UseId,
    name: &'s str,
    at: usize,
    guard: Option<usize>,
    /// A closure that took the variable along has given its own copy another value, or can have.
    is_rewritten: bool,
    is_passed: bool,
}

/// `if ($row instanceof Row) { ... }`
struct Guard<'s> {
    name: &'s str,
    /// The number of functions around it.
    depth: usize,
    from: usize,
    ty: TermId,
    narrowed: Option<DeclId>,
}

struct Php<'a, 's> {
    b: &'a mut Builder<'s>,
    /// The file, or the part of it that one namespace has.
    section: ScopeId,
    space: Space,
    classes: Vec<Class>,
    frames: Vec<Frame<'s>>,
    guards: Vec<Guard<'s>>,
    /// The ones around the place.
    active: Vec<usize>,
    /// The variable that the condition tests which was read last, and the type.
    tested: Option<(&'s str, TermId)>,
    /// The full names of types that the file uses, without those of its clauses.
    known: HashedMap<String, bool>,
    /// The clauses whose name the file uses, and whether it only stands in front of others: `K\Row` after `use App\Kit as K;`.
    spaces: HashedMap<ImportId, bool>,
}

fn is_name(node: Node) -> bool {
    matches!(node.kind(), "name" | "qualified_name" | "relative_name" | "relative_scope")
}

/// The last part of a name, which is what a reader points at.
fn leaf(node: Node) -> Node {
    match node.kind() {
        "qualified_name" | "relative_name" | "namespace_name" => parts(node).last().unwrap_or(node),
        _ => node,
    }
}

impl<'s> Lowering<'s> for Php<'_, 's> {
    fn builder(&mut self) -> &mut Builder<'s> {
        self.b
    }

    fn read(&mut self, node: Node) -> TermId {
        match node.kind() {
            "variable_name" => return self.variable(node, Usage::Read),
            "name" | "qualified_name" | "relative_name" => return self.named(node, Room::Constant, Usage::Read),
            "relative_scope" | "named_type" | "optional_type" | "type_list" | "union_type" => return self.written(node),
            "namespace_use_declaration" => self.imports(node),
            "const_declaration" => self.constants(node),
            "class_declaration" | "interface_declaration" | "trait_declaration" | "enum_declaration" => {
                self.at_top(|php| {
                    php.class(node, Builder::unknown());
                });
            }
            "function_definition" => self.at_top(|php| {
                php.function(node);
            }),
            "method_declaration" | "anonymous_function" | "arrow_function" | "property_hook" => return self.function(node),
            "property_declaration" => self.properties(node),
            "enum_case" => self.case(node),
            "attribute" => self.attribute(node),
            "global_declaration" => self.children(node),
            "dynamic_variable_name" => match in_braces(node) {
                Some(_) => return self.variable(node, Usage::Read),
                None => self.children(node),
            },
            "goto_statement" | "named_label_statement" => {
                for word in parts(node) {
                    self.excluded(word);
                }
            }
            "string" | "encapsed_string" | "heredoc_body" | "nowdoc_body" | "shell_command_expression" => self.text(node),
            "include_expression" | "include_once_expression" | "require_expression" | "require_once_expression" => {
                self.include(node);
            }
            "if_statement" | "conditional_expression" => return self.choice(node),
            _ => return self.value(node),
        }
        Builder::unknown()
    }
}

impl<'s> Php<'_, 's> {
    fn file(&mut self, root: Node) {
        let is_open = |node: &Node| node.kind() == "namespace_definition" && node.child_by_field_name("body").is_none();
        let statements: Vec<_> = parts(root).collect();
        let first = statements.iter().position(is_open).unwrap_or(statements.len());
        self.part(&statements[..first], None);
        let mut rest = &statements[first..];
        while let Some((head, behind)) = rest.split_first() {
            let next = behind.iter().position(is_open).unwrap_or(behind.len());
            let end = behind.get(next).map_or(root.end_byte(), |next| next.start_byte());
            self.in_space(*head, head.start_byte()..end, |php| php.part(&behind[..next], None));
            rest = &behind[next..];
        }
    }

    /// Reads the statements of a file or of one of its namespaces.
    fn part(&mut self, statements: &[Node], frame: Option<Frame<'s>>) {
        let slots = Slots::of(self.b.source, statements.iter().copied(), true);
        self.frames.push(frame.unwrap_or(Frame {
            scope: self.section,
            slots,
            decls: HashedMap::default(),
            taken: HashedSet::default(),
            takes_all: false,
            is_file: true,
            this: None,
            untyped: HashedMap::default(),
            handed: HashedMap::default(),
            open: Vec::new(),
        }));
        for statement in statements {
            match statement.child_by_field_name("body").filter(|_| statement.kind() == "namespace_definition") {
                Some(body) => self.in_space(*statement, statement.byte_range(), |php| {
                    php.part(&parts(body).collect::<Vec<_>>(), None);
                }),
                None => {
                    self.node(*statement);
                }
            }
        }
        self.close();
    }

    /// Reads a part of the file that one namespace has.
    fn in_space(&mut self, head: Node, range: Range<usize>, work: impl FnOnce(&mut Self)) {
        let span = self.b.byte_span(&range);
        let scope = self.b.enter(ScopeKind::Module, span);
        let before = (std::mem::take(&mut self.space), std::mem::replace(&mut self.section, scope));
        if let Some(name) = head.child_by_field_name("name") {
            let full: Vec<_> = parts(name).map(|part| self.b.text(part)).collect();
            self.space.name = full.join("\\");
            self.prefix(name);
            let (word, key) = (leaf(name), Room::Namespace.full(&self.space.name));
            let flags = Flags::EXPORTED | Flags::UNLISTED;
            let decl = self.declare(word, &key, DeclKind::Namespace, flags.into(), scope, TOP);
            let whole = self.b.name(&self.space.name);
            self.b.facts.also.push((decl, whole));
            self.b.facts.scopes[scope].decl = Some(decl);
        }
        work(self);
        (self.space, self.section) = before;
        self.b.leave();
    }

    /// Runs `work` where the declarations of the file stand. What a function declares inside is there for everybody.
    fn at_top(&mut self, work: impl FnOnce(&mut Self)) {
        let before = self.b.stand_in(self.section);
        work(self);
        self.b.stand_in(before);
    }

    /// Whether the code around the place may never run.
    fn is_chosen(&self, node: Node) -> bool {
        let Some(around) = node.parent() else { return false };
        self.frames.iter().any(|frame| !frame.is_file)
            || !matches!(around.kind(), "program" | "namespace_definition")
                && around.parent().is_none_or(|next| next.kind() != "namespace_definition")
    }

    /// Whether the code around the place runs unless the function is there already.
    fn is_spare(&self, node: Node) -> bool {
        let block = node.parent().filter(|around| matches!(around.kind(), "compound_statement" | "colon_block"));
        let Some(test) = block.unwrap_or(node).parent().filter(|around| around.kind() == "if_statement") else { return false };
        let negated = test.child_by_field_name("condition").and_then(first_part).filter(|inner| {
            inner.child_by_field_name("operator").is_some_and(|sign| sign.kind() == "!")
        });
        let called = negated.and_then(|inner| inner.child_by_field_name("argument")?.child_by_field_name("function"));
        let is_asked = |name: Node| self.b.text(name).trim_start_matches('\\').eq_ignore_ascii_case("function_exists");
        self.frames.iter().all(|frame| frame.is_file) && called.is_some_and(is_asked)
    }

    /// Declares a name that is known by a key, and by its plain word in a text that nobody can read.
    fn declare(
        &mut self,
        word: Node,
        key: &str,
        kind: DeclKind,
        flags: Properties,
        scope: ScopeId,
        container: TypePath,
    ) -> DeclId {
        let text = self.b.text(word);
        let name = self.b.name_as(key, text);
        let decl = self.b.declare_at(word, name, kind, flags, scope, container);
        self.also_by_word(decl, text, key);
        decl
    }

    fn also_by_word(&mut self, decl: DeclId, text: &str, key: &str) {
        let word = text.to_ascii_lowercase();
        // `$row->size`, `take(size: 1)` and `"${size}"` spell `$size` without its sign.
        for other in [Some(&*word), word.strip_prefix('$')].into_iter().flatten().filter(|other| *other != key) {
            let other = self.b.name(other);
            self.b.facts.also.push((decl, other));
        }
    }

    /// Declares something that other files can name.
    fn declare_top(&mut self, around: Node, word: Node, room: Room, kind: DeclKind) -> DeclId {
        let text = self.b.text(word);
        let mut flags = Properties::from(Flags::EXPORTED);
        if self.is_chosen(around) {
            flags |= marks::CHOSEN;
        }
        if room == Room::Function && !self.space.is_global() && self.is_spare(around) {
            flags |= marks::SPARE;
        }
        // Everybody can name it once the function around it has run, but the file does not offer it.
        if self.frames.iter().any(|frame| !frame.is_file) {
            flags |= Flags::IMPLICIT_PRIVATE;
        }
        let file = self.b.path.rsplit('/').next().unwrap_or_default();
        let stem = file.split('.').next().unwrap_or_default();
        if room == Room::Type && text.strip_suffix(stem).is_some_and(|rest| rest.is_empty() || rest.ends_with('_')) {
            flags |= marks::NAMED;
        }
        let key = room.full(&self.space.own(text));
        self.declare(word, &key, kind, flags, self.section, TOP)
    }

    fn excluded(&mut self, word: Node) {
        self.b.add_use(word, Place::Excluded(Exclusion::Description), Usage::Read);
    }

    /// The parts of a name in front of the last one. The first one can be what a clause gives another name.
    fn prefix(&mut self, name: Node) {
        let last = leaf(name);
        for part in parts(name).filter(|part| *part != last) {
            let words: Vec<_> = if part.kind() == "namespace_name" { parts(part).collect() } else { vec![part] };
            for word in words {
                self.excluded(word);
            }
        }
    }

    /// A use of a name by what the namespace and the clauses make of it.
    fn named(&mut self, node: Node, room: Room, usage: Usage) -> TermId {
        let written = self.b.text(node);
        let names::Meant { full, or_global, import } = self.space.meant(room, written);
        let word = leaf(node);
        let taken = import.as_ref().filter(|_| word == node);
        if word != node {
            self.qualifier(node, import.as_ref());
        }
        let text = self.b.text(word);
        let id = match taken {
            Some(taken) => self.taken_name(word, room, taken, usage),
            None => {
                let name = self.b.name_as(&room.full(&full), text);
                self.b.add_use_as(word, name, Place::Bare, usage)
            }
        };
        if or_global {
            let other = self.b.name_as(&room.full(written), text);
            let own = self.b.facts.uses[id].name;
            self.b.facts.use_names.push((own, other));
        }
        let is_qualified = word != node;
        if room == Room::Type && (is_qualified || import.is_none()) {
            *self.known.entry(full).or_default() |= is_qualified;
        }
        self.b.term(Term::Name(id))
    }

    /// A use of what a clause takes, by the name that it has here.
    fn taken_name(&mut self, word: Node, room: Room, taken: &Taken, usage: Usage) -> UseId {
        let is_space = usage == Usage::Qualifier;
        self.spaces.entry(taken.import).and_modify(|all| *all &= is_space).or_insert(is_space);
        let text = self.b.text(word);
        let (key, lexical) = match taken.alias {
            Some(decl) => (text.to_ascii_lowercase(), Lexical::Local(decl)),
            None => (room.full(&taken.full), Lexical::Import(taken.import)),
        };
        let name = self.b.name_as(&key, text);
        let id = self.b.add_use_as(word, name, Place::Bare, usage);
        self.b.facts.uses[id].lexical = lexical;
        id
    }

    /// `ORM` in `ORM\Column` is a use of what the clause takes.
    fn qualifier(&mut self, node: Node, import: Option<&Taken>) {
        let Some(import) = import else { return self.prefix(node) };
        let last = leaf(node);
        let words = parts(node).filter(|part| *part != last);
        let words: Vec<_> = words.flat_map(|part| if part.kind() == "namespace_name" { parts(part).collect() } else { vec![part] }).collect();
        for (at, word) in words.into_iter().enumerate() {
            if at > 0 {
                self.excluded(word);
                continue;
            }
            self.taken_name(word, Room::Type, import, Usage::Qualifier);
        }
    }

    /// The name of a class, also by a keyword.
    fn class_name(&mut self, node: Node, usage: Usage) -> TermId {
        let text = self.b.text(node).to_ascii_lowercase();
        let class = self.classes.last();
        let (key, decl, path) = match (&*text, class) {
            ("self" | "static", Some(class)) => (class.key.clone(), class.decl, Some(class.path)),
            ("parent", Some(class)) => (class.base.clone(), None, None),
            ("self" | "static" | "parent", None) => (None, None, None),
            _ => return self.named(node, Room::Type, usage),
        };
        let Some(key) = key else {
            self.excluded(node);
            return path.map_or(Builder::unknown(), |path| self.itself(path));
        };
        let name = self.b.name_as(&keyword(&key), self.b.text(node));
        let id = self.b.add_use_as(node, name, Place::Bare, usage);
        if let Some(decl) = decl {
            self.b.facts.uses[id].lexical = Lexical::Local(decl);
        }
        match path {
            Some(path) => self.itself(path),
            None => self.b.term(Term::Name(id)),
        }
    }

    /// The class itself. Code can also run for a class below it. `static` names that one then, as `$this` has its methods.
    fn itself(&mut self, class: TypePath) -> TermId {
        self.b.term(Term::This { class, instance: false })
    }

    /// Something that only helps a reader.
    fn likely(&mut self, term: Term) -> TermId {
        let open = self.b.term(Term::Unknown);
        self.b.facts.hints.push((open, term));
        open
    }

    /// A written type, if it has one class.
    fn written(&mut self, node: Node) -> TermId {
        match node.kind() {
            "named_type" | "optional_type" | "type_list" | "union_type" => {
                let (mut found, mut others) = (Vec::new(), false);
                for part in parts(node) {
                    let term = self.written(part);
                    match part.kind() {
                        "primitive_type" | "null" => others |= !self.b.text(part).eq_ignore_ascii_case("null") && node.kind() == "union_type",
                        _ => found.push(term),
                    }
                }
                match found[..] {
                    [only] if !others => only,
                    _ => Builder::unknown(),
                }
            }
            _ if is_name(node) => self.class_name(node, Usage::Type),
            _ => {
                self.children(node);
                Builder::unknown()
            }
        }
    }

    /// `use App\{Row, function read as take}`
    fn imports(&mut self, node: Node) {
        let of = |node: Node| node.child_by_field_name("type").map(|word| word.kind().to_string());
        // Written once, in front of the first clause: `use function App\read, App\write;`
        let whole = of(node).or_else(|| first_part(node).and_then(of));
        let mut before = String::new();
        for part in parts(node) {
            match part.kind() {
                "namespace_name" => {
                    before = format!("{}\\", self.b.text(part));
                    self.prefix(part);
                    self.excluded(leaf(part));
                }
                "namespace_use_clause" => self.import(part, &before, whole.as_deref()),
                _ => {
                    for clause in parts(part) {
                        let own = of(clause);
                        self.import(clause, &before, own.as_deref().or(whole.as_deref()));
                    }
                }
            }
        }
    }

    fn import(&mut self, clause: Node, before: &str, kind: Option<&str>) {
        let Some(target) = parts(clause).find(|part| is_name(*part)) else { return self.children(clause) };
        let room = match kind {
            Some("function") => Room::Function,
            Some("const") => Room::Constant,
            _ => Room::Type,
        };
        let full = format!("{before}{}", self.b.text(target).trim_start_matches('\\'));
        let (word, other) = (leaf(target), clause.child_by_field_name("alias"));
        self.b.arrive(clause);
        let taken = self.b.name_as(&room.full(&full), self.b.text(word));
        let local = other.unwrap_or(word);
        // No other file knows the name that it has here.
        let own = other.map_or(taken, |other| self.b.name_as(&self.b.text(other).to_ascii_lowercase(), self.b.text(other)));
        let mut import = Import::new(full.as_str().into(), ImportKind::Named(taken), self.section);
        import.imported_span = Some(self.b.span(word));
        import.local_span = Some(self.b.span(local));
        import.local = Some(own);
        let id = self.b.import(import);
        self.prefix(target);
        let usage = match room {
            Room::Function => Usage::Named,
            Room::Constant => Usage::Read,
            _ => Usage::Type,
        };
        let of = self.b.add_use_as(word, taken, Place::Import(id), usage);
        // The other name is a thing of this file, also where nobody here knows what it stands for.
        let alias = other.map(|other| {
            let kind = match room {
                Room::Function => DeclKind::Function,
                Room::Constant => DeclKind::Variable,
                _ => DeclKind::Type,
            };
            self.other_name(other, own, kind, Flags::default(), (self.section, TOP), of)
        });
        self.space.imports.insert(room.member(self.b.text(local)), Taken { full, import: id, alias });
    }

    /// Declares another name for what a use means.
    fn other_name(
        &mut self,
        word: Node,
        name: NameId,
        kind: DeclKind,
        flags: Flags,
        (scope, container): (ScopeId, TypePath),
        of: UseId,
    ) -> DeclId {
        let decl = self.b.declare_at(word, name, kind, flags | Flags::ALIAS | Flags::UNLISTED, scope, container);
        let of = self.b.term(Term::Name(of));
        self.b.facts.decls[decl].typing = Typing::Written(of);
        decl
    }

    /// Marks the classes that come along with the one that gives the file its name.
    fn beside(&mut self) {
        let file = self.b.path.rsplit('/').next().unwrap_or_default();
        let (stem, facts) = (file.split('.').next().unwrap_or_default(), &self.b.facts);
        let classes = || facts.decls.iter().filter(|(_, decl)| room_of(facts, decl) == Room::Type && !decl.flags.has(Flags::ALIAS | Flags::MEMBER));
        let named = classes().find(|(_, decl)| !marks::chosen(decl.flags) && facts.text(decl.name) == stem);
        let Some((named, space)) = named.map(|(id, decl)| (id, space_of(facts, decl.scope))) else { return };
        let others = classes().filter(|(id, decl)| *id != named && space_of(facts, decl.scope) == space);
        let others: Vec<_> = others.map(|(id, _)| id).collect();
        for id in others {
            self.b.facts.decls[id].flags |= marks::BESIDE;
        }
    }

    /// The types of which another file can hold the declaration without being listed. A clause says that by itself.
    fn sought(&mut self, known: HashedMap<String, bool>) {
        let own: HashedSet<_> = self.b.facts.decls.iter().map(|(_, decl)| self.b.facts.name(decl.name)).collect();
        let is_other = |full: &str| !own.contains(&Name::new(&Room::Type.full(full)));
        let mut known: Vec<_> = known.into_iter().filter(|(full, _)| is_other(full)).collect();
        known.sort_unstable();
        for (full, is_qualified) in known {
            // `new \Far\Row` needs the package like a clause.
            let kind = if is_qualified { ImportKind::Effect } else { ImportKind::Around };
            self.b.facts.imports.push(Import::new(full.trim_start_matches('\\').into(), kind, Builder::module_scope()));
        }
    }

    fn include(&mut self, node: Node) {
        let Some(path) = first_part(node) else { return };
        // `__DIR__ . "/kit.php"`
        let is_joined = path.kind() == "binary_expression"
            && path.child_by_field_name("operator").is_some_and(|sign| sign.kind() == ".");
        let start = path.child_by_field_name("left").filter(|_| is_joined);
        let steps = start.and_then(|start| self.steps_up(start));
        let text = if is_joined { path.child_by_field_name("right") } else { Some(path) };
        let text = text.filter(|text| matches!(text.kind(), "string" | "encapsed_string"));
        let word = text.filter(|text| text_in(self.b.source, *text).is_some()).and_then(first_part);
        // Without a slash the text is the end of the name of a folder.
        let is_path = |word: &Node| !is_joined || steps.is_some() && self.b.text(*word).starts_with('/');
        let Some(word) = word.filter(is_path) else {
            let import = Import { way: Way::Require, ..Import::new("".into(), ImportKind::Around, self.b.scope()) };
            self.b.facts.imports.push(import);
            return self.children(node);
        };
        if let Some(start) = start {
            self.node(start);
        }
        let written = self.b.text(word);
        let from = match (steps, written.trim_start_matches('/')) {
            (None, _) => written.into(),
            (Some(1), below) if !below.starts_with("../") => format!("./{below}"),
            (Some(steps), below) => format!("{}{below}", "../".repeat(steps - 1)),
        };
        let import = Import { way: Way::Require, ..Import::new(from.into(), ImportKind::Star, self.b.scope()) };
        let id = self.b.import(import);
        self.b.add_use(word, Place::Address(Some(id)), Usage::Read);
    }

    /// How many folders a path stands above the file itself: one for `__DIR__`, two for `dirname(dirname(__FILE__))`.
    /// Nothing if it is no folder, or if somebody else says where it is: `ABSPATH`.
    fn steps_up(&self, path: Node) -> Option<usize> {
        let (mut path, mut steps) = (path, 0_usize);
        while path.kind() == "function_call_expression" {
            let name = self.b.text(path.child_by_field_name("function")?);
            let mut arguments = parts(path.child_by_field_name("arguments")?);
            if !name.trim_start_matches('\\').eq_ignore_ascii_case("dirname") {
                return None;
            }
            path = unnamed(arguments.next()?)?;
            steps = steps.checked_add(match arguments.next() {
                Some(count) => self.b.text(unnamed(count)?).parse().ok().filter(|count| *count > 0)?,
                None => 1,
            })?;
        }
        match &*self.b.text(path).to_ascii_uppercase() {
            "__DIR__" => steps.checked_add(1),
            "__FILE__" => Some(steps),
            _ => None,
        }
        .filter(|steps| (1..=MOST_STEPS).contains(steps))
    }

    /// Takes note of what a text can name, and reads the code in its holes.
    fn text(&mut self, node: Node) {
        if let Some(range) = content(node) {
            let text = self.b.source[range.clone()].replace("\\\\", "\\");
            let (span, keys) = (self.b.byte_span(&range), quoted(&text));
            for key in &keys {
                let name = self.b.name_as(key, &text);
                self.b.facts.quotes.push((name, span));
            }
            if let Some((name, _)) = self.b.facts.quotes.last().copied().filter(|_| !keys.is_empty()) {
                self.b.push_use(name, span, Place::Excluded(Exclusion::Description), Usage::Read);
            }
            return;
        }
        let mut is_code = false;
        for piece in node.children(&mut node.walk()) {
            // `"$rows[key]"` needs no quotes around the key.
            let is_bare = !std::mem::replace(&mut is_code, piece.kind() == "{") && piece.kind() == "subscript_expression";
            if !piece.is_named() {
                continue;
            }
            let key = piece.named_child(1).filter(|key| is_bare && key.kind() == "name");
            match key {
                Some(key) => {
                    first_part(piece).into_iter().for_each(|of| {
                        self.node(of);
                    });
                    self.excluded(key);
                }
                None => {
                    self.node(piece);
                }
            }
        }
    }

    fn attribute(&mut self, node: Node) {
        let Some(name) = first_part(node) else { return };
        let of = self.class_name(name, Usage::Type);
        let call = self.b.term(Term::Unknown);
        let arguments = node.child_by_field_name("parameters");
        let (args, _) = self.arguments(call, arguments);
        self.b.facts.terms[call] = Term::Construct(of, args);
    }

    fn constants(&mut self, node: Node) {
        let class = self.classes.last().map(|class| (class.scope, class.path)).filter(|(scope, _)| *scope == self.b.scope());
        let mut flags = self.visibility(node) | Flags::STATIC;
        // The API of a file lists the constants of its classes.
        if !flags.has(Flags::GUARDED) {
            flags.remove(Flags::IMPLICIT_PRIVATE);
        }
        for part in parts(node) {
            if part.kind() != "const_element" {
                self.node(part);
                continue;
            }
            let Some(word) = first_part(part) else { continue };
            match class {
                Some((scope, path)) => {
                    let key = Room::Constant.member(self.b.text(word));
                    self.declare(word, &key, DeclKind::Variable, flags, scope, path);
                }
                None => {
                    self.declare_top(node, word, Room::Constant, DeclKind::Variable);
                }
            }
            for value in parts(part).skip(1) {
                self.node(value);
            }
        }
    }

    /// The flags of a member.
    fn visibility(&self, node: Node) -> Properties {
        let mut flags = Flags::MEMBER | Flags::EXPORTED | Flags::IMPLICIT_PRIVATE;
        for part in parts(node) {
            match part.kind() {
                "visibility_modifier" => match &*self.b.text(part).to_ascii_lowercase() {
                    "private" => flags |= Flags::PRIVATE | Flags::GUARDED,
                    "protected" => flags |= Flags::GUARDED,
                    _ => {}
                },
                "static_modifier" => flags |= Flags::STATIC,
                "abstract_modifier" => flags |= Flags::OVERRIDABLE,
                _ => {}
            }
        }
        flags.into()
    }

    /// Reads a class, and for one without a name the arguments of the call that makes an object of it.
    fn class(&mut self, node: Node, call: TermId) -> (TypePath, List) {
        let word = node.child_by_field_name("name");
        let (mut decl, mut bases, mut path, mut args) = (None, Vec::new(), TOP, List::default());
        let base = parts(node).find(|part| part.kind() == "base_clause").filter(|_| node.kind() != "interface_declaration");
        let base = base.and_then(first_part).map(|base| {
            let meant = self.space.meant(Room::Type, self.b.text(base));
            Room::Type.full(&meant.full)
        });
        for part in parts(node) {
            match part.kind() {
                _ if Some(part) == word => {
                    let kind = match node.kind() {
                        "interface_declaration" => DeclKind::Interface,
                        "enum_declaration" => DeclKind::Type,
                        _ => DeclKind::Class,
                    };
                    let id = self.declare_top(node, part, Room::Type, kind);
                    let mark = match node.kind() {
                        "trait_declaration" => Some(marks::TRAIT),
                        "enum_declaration" => Some(marks::ENUM),
                        _ => None,
                    };
                    let key = keyword(&Room::Type.full(&self.space.own(self.b.text(part))));
                    let itself = self.b.name_as(&key, "self");
                    self.b.facts.also.push((id, itself));
                    if let Some(mark) = mark {
                        self.b.facts.decls[id].flags |= mark;
                    }
                    if parts(node).any(|part| part.kind() == "abstract_modifier") {
                        self.b.facts.decls[id].flags |= Flags::OVERRIDABLE;
                    }
                    decl = Some(id);
                }
                "base_clause" | "class_interface_clause" => {
                    let kind = if part.kind() == "base_clause" { BaseKind::Extends } else { BaseKind::Implements };
                    for name in parts(part) {
                        let term = self.class_name(name, Usage::Type);
                        bases.push((kind, term, self.b.span(leaf(name))));
                    }
                }
                "declaration_list" | "enum_declaration_list" => {
                    // Without its traits nobody knows what the class has.
                    path = self.b.path_or_unnamed(decl);
                    for (kind, term, at) in bases.drain(..) {
                        self.b.base(path, kind, term, Some(at));
                    }
                    let scope = self.b.enter(ScopeKind::Type, self.b.span(part));
                    self.b.facts.scopes[scope].decl = decl;
                    self.b.enter_container(path);
                    let key = decl.map(|id| {
                        let text = self.b.facts.text(self.b.facts.decls[id].name).to_string();
                        Room::Type.full(&self.space.own(&text))
                    });
                    self.classes.push(Class { decl, path, scope, key, base: base.clone() });
                    for member in parts(part) {
                        if member.kind() == "use_declaration" {
                            self.traits(member);
                        } else {
                            self.node(member);
                        }
                    }
                    self.classes.pop();
                    self.b.leave_container();
                    self.b.leave();
                }
                "arguments" => args = self.arguments(call, Some(part)).0,
                _ => {
                    self.node(part);
                }
            }
        }
        (path, args)
    }

    /// `use Named, Sized { Named::go insteadof Sized; Sized::go as run; }`
    fn traits(&mut self, node: Node) {
        let Some(path) = self.classes.last().map(|class| class.path) else { return self.children(node) };
        let mut terms = Vec::new();
        for part in parts(node) {
            if is_name(part) {
                let term = self.class_name(part, Usage::Type);
                self.b.base(path, BaseKind::Embeds, term, Some(self.b.span(leaf(part))));
                // The code of a trait asks for members of the classes that take it.
                let full = Room::Type.full(&self.space.meant(Room::Type, self.b.text(part)).full);
                let taker = self.b.term(Term::This { class: path, instance: true });
                let both = self.b.term(Term::Dispatch(term, taker));
                self.b.base(below(Name::new(&full)), BaseKind::Embeds, both, None);
                terms.push(term);
                continue;
            }
            let only = if let [only] = terms[..] { Some(only) } else { None };
            parts(part).for_each(|choice| self.adapted(choice, only));
        }
    }

    /// The choice of a method, or another name for it. The class has the name then for what is written here. `only` is the
    /// trait, if the class takes no other one here.
    fn adapted(&mut self, choice: Node, only: Option<TermId>) {
        let mut of = None;
        for part in parts(choice) {
            match (part.kind(), of) {
                ("visibility_modifier", _) => {}
                ("class_constant_access_expression", _) => {
                    let mut names = parts(part);
                    let class = names.next().map_or(Builder::unknown(), |of| self.class_name(of, Usage::Type));
                    let Some(word) = names.next() else { continue };
                    let method = self.method(word, Place::Member(class));
                    of = Some(method);
                    if choice.kind() == "use_instead_of_clause" {
                        self.chosen(word, method);
                    }
                }
                ("name", Some(of)) if choice.kind() == "use_as_clause" => self.chosen(part, of),
                // With several traits, nobody says from which one it is.
                ("name", None) => of = Some(self.method(part, only.map_or(Place::Unplaced, Place::Member))),
                _ => {
                    self.class_name(part, Usage::Type);
                }
            }
        }
    }

    fn chosen(&mut self, word: Node, of: UseId) {
        let Some(class) = self.classes.last().map(|class| (class.scope, class.path)) else { return };
        let key = Room::Function.member(self.b.text(word));
        let name = self.b.name_as(&key, self.b.text(word));
        let decl = self.other_name(word, name, DeclKind::Function, Flags::MEMBER | Flags::METHOD, class, of);
        self.also_by_word(decl, self.b.text(word), &key);
    }

    fn method(&mut self, word: Node, place: Place) -> UseId {
        let name = self.b.name_as(&Room::Function.member(self.b.text(word)), self.b.text(word));
        self.b.add_use_as(word, name, place, Usage::Read)
    }

    fn properties(&mut self, node: Node) {
        let Some((scope, path)) = self.classes.last().map(|class| (class.scope, class.path)) else { return self.children(node) };
        let (flags, mut ty) = (self.visibility(node), None);
        for part in parts(node) {
            if Some(part) == node.child_by_field_name("type") {
                ty = Some(self.written(part));
                continue;
            }
            let Some(word) = part.child_by_field_name("name").filter(|_| part.kind() == "property_element") else {
                self.node(part);
                continue;
            };
            let key = Room::Variable.member(self.b.text(word));
            let decl = self.declare(word, &key, DeclKind::Variable, flags, scope, path);
            if let Some(ty) = ty {
                self.b.facts.decls[decl].typing = Typing::Written(ty);
            }
            for value in parts(part).filter(|value| *value != word) {
                self.node(value);
            }
        }
    }

    fn case(&mut self, node: Node) {
        let class = self.classes.last().map(|class| (class.scope, class.path));
        for part in parts(node) {
            match class.filter(|_| Some(part) == node.child_by_field_name("name")) {
                Some((scope, path)) => {
                    let key = Room::Constant.member(self.b.text(part));
                    let flags = Flags::MEMBER | Flags::EXPORTED | Flags::STATIC;
                    let decl = self.declare(part, &key, DeclKind::Variable, flags.into(), scope, path);
                    let ty = self.b.term(Term::This { class: path, instance: true });
                    self.b.facts.decls[decl].typing = Typing::Written(ty);
                }
                None => {
                    self.node(part);
                }
            }
        }
    }

    /// Anything that runs: a function, a method, a closure or an accessor.
    fn function(&mut self, node: Node) -> TermId {
        let word = node.child_by_field_name("name");
        let class = self.classes.last().map(|class| (class.scope, class.path));
        let is_method = matches!(node.kind(), "method_declaration" | "property_hook");
        let flags = self.visibility(node);
        let is_closure = matches!(node.kind(), "anonymous_function" | "arrow_function");
        let outer = self.frames.last().and_then(|frame| frame.this);
        let this = match node.kind() {
            "function_definition" => None,
            _ if flags.has(Flags::STATIC) => None,
            _ if is_closure => outer,
            _ => class.map(|(_, path)| path),
        };
        let (mut decl, mut entered, mut signature) = (None, false, Signature::default());
        let body = node.child_by_field_name("body");
        for part in parts(node) {
            if Some(part) == word {
                decl = Some(match class.filter(|_| is_method) {
                    Some((scope, path)) => {
                        let mut flags = flags | Flags::METHOD;
                        if body.is_none() {
                            flags |= Flags::SIGNATURE | Flags::OVERRIDABLE;
                        }
                        let key = Room::Function.member(self.b.text(part));
                        self.declare(part, &key, DeclKind::Function, flags, scope, path)
                    }
                    None => self.declare_top(node, part, Room::Function, DeclKind::Function),
                });
                continue;
            }
            let is_head = matches!(part.kind(), "attribute_list" | "name") || part.kind().ends_with("_modifier");
            if !entered && !is_head {
                entered = true;
                let scope = self.b.enter(ScopeKind::Function, self.b.byte_span(&(part.start_byte()..node.end_byte())));
                let each = &mut self.b.facts.scopes[scope];
                each.decl = decl;
                each.unnamed = if node.kind() == "arrow_function" { Unnamed::Arrow } else { Unnamed::Function };
                self.frames.push(Frame {
                    scope,
                    slots: Slots::of(self.b.source, body.into_iter(), false),
                    decls: HashedMap::default(),
                    taken: HashedSet::default(),
                    takes_all: node.kind() == "arrow_function",
                    is_file: false,
                    this,
                    untyped: HashedMap::default(),
                    handed: HashedMap::default(),
                    open: Vec::new(),
                });
            }
            match part.kind() {
                "formal_parameters" => {
                    // PHP accepts a property among the parameters of the constructor alone.
                    let name = node.child_by_field_name("name").map(|name| self.b.text(name));
                    let makes = name.is_some_and(|name| name.eq_ignore_ascii_case("__construct"));
                    self.parameters(part, makes, &mut signature);
                }
                "anonymous_function_use_clause" => self.taken(part),
                "name" => self.excluded(part),
                _ if Some(part) == node.child_by_field_name("return_type") => {
                    let ty = if self.b.text(part).trim_start_matches('?').eq_ignore_ascii_case("static") {
                        self.written(part);
                        class.map_or(Builder::unknown(), |(_, class)| self.likely(Term::This { class, instance: true }))
                    } else {
                        self.written(part)
                    };
                    signature.results = self.b.list(&[ty]);
                }
                _ => {
                    self.node(part);
                }
            }
        }
        let id = self.b.facts.signatures.push(signature);
        if let Some(decl) = decl {
            self.b.facts.decls[decl].signature = Some(id);
        }
        if entered {
            self.close();
            self.b.leave();
        }
        if is_closure { self.b.term(Term::Function(id)) } else { Builder::unknown() }
    }

    fn parameters(&mut self, list: Node, makes: bool, signature: &mut Signature) {
        let (mut params, mut is_open) = (Vec::new(), false);
        for each in parts(list) {
            let name = each.child_by_field_name("name");
            let word = name.and_then(|name| if name.kind() == "by_ref" { first_part(name) } else { Some(name) });
            let Some(word) = word.filter(|word| word.kind() == "variable_name") else {
                self.node(each);
                continue;
            };
            let is_many = each.kind() == "variadic_parameter";
            let is_optional = each.child_by_field_name("default_value").is_some();
            let (mut ty, mut declared) = (Builder::unknown(), None);
            for part in parts(each) {
                if Some(part) == name {
                    let is_property = makes && each.kind() == "property_promotion_parameter";
                    declared = Some(self.parameter(each, word, ty, is_property));
                } else if Some(part) == each.child_by_field_name("type") {
                    ty = self.written(part);
                } else {
                    self.node(part);
                }
            }
            let label = self.b.name_as(&Room::Variable.member(self.b.text(word)), self.b.text(word));
            let marks = match () {
                _ if is_many => Marks::MANY | Marks::ANY_NAME,
                _ if is_optional => Marks::OPTIONAL,
                () => Marks::default(),
            };
            let is_shared = parts(each).any(|part| matches!(part.kind(), "reference_modifier" | "by_ref"));
            let marks = if is_shared { marks | Marks::SHARED } else { marks };
            params.push((ty, Tag { label: Some(label), parameter: declared, marks }));
            is_open |= is_many;
            if !is_many && !is_optional {
                signature.min_args = signature.min_args.saturating_add(1);
            }
        }
        signature.params = self.b.tagged(&params);
        signature.max_args = if is_open { None } else { count(params.len()) };
    }

    /// A parameter, which can be a property as well. Both stand for the same value only when the object is made.
    fn parameter(&mut self, each: Node, word: Node, ty: TermId, is_property: bool) -> DeclId {
        let text = self.b.text(word);
        let key = Room::Variable.member(text);
        if let Some(class) = self.classes.last().filter(|_| is_property) {
            let (scope, path) = (class.scope, class.path);
            let flags = self.visibility(each);
            let property = self.declare(word, &key, DeclKind::Variable, flags, scope, path);
            self.b.facts.decls[property].typing = Typing::Written(ty);
        }
        let decl = self.declare(word, &key, DeclKind::Variable, (Flags::PARAMETER | Flags::OUTLINE_HIDDEN).into(), self.b.scope(), TOP);
        let frame = self.frames.last_mut().expect("the function has just been entered");
        frame.decls.insert(plain(self.b.source, word), (decl, 0));
        let is_fixed = !frame.slots.writes.contains_key(plain(self.b.source, word));
        if is_fixed && each.kind() != "variadic_parameter" {
            self.b.facts.decls[decl].typing = Typing::Written(ty);
        }
        self.share(decl);
        decl
    }

    /// `use ($rows, &$size)` names variables of the function around the closure.
    fn taken(&mut self, clause: Node) {
        for part in parts(clause) {
            let word = if part.kind() == "by_ref" { first_part(part) } else { Some(part) };
            let Some(word) = word.filter(|word| word.kind() == "variable_name") else { continue };
            let name = plain(self.b.source, word);
            let inner = self.frames.pop().expect("the closure has just been entered");
            self.variable(word, Usage::Read);
            self.frames.push(Frame { taken: inner.taken.into_iter().chain([name]).collect(), ..inner });
        }
    }

    /// `if ($row instanceof Row) { $row->go(); }`
    fn choice(&mut self, node: Node) -> TermId {
        let (condition, body) = (node.child_by_field_name("condition"), node.child_by_field_name("body"));
        for part in parts(node) {
            if Some(part) == condition {
                self.tested = None;
                self.node(part);
                let inner = if part.kind() == "parenthesized_expression" { first_part(part) } else { Some(part) };
                let is_test = inner.is_some_and(|inner| {
                    inner.kind() == "binary_expression"
                        && inner.child_by_field_name("operator").is_some_and(|sign| sign.kind() == "instanceof")
                });
                self.tested = self.tested.take().filter(|_| is_test);
            } else if let Some((name, ty)) = self.tested.take().filter(|_| Some(part) == body) {
                let guard = Guard { name, depth: self.frames.len(), from: part.start_byte(), ty, narrowed: None };
                // Its number stays, because a use in there waits for the end of the function.
                self.active.push(self.guards.len());
                self.guards.push(guard);
                self.node(part);
                self.active.pop();
            } else {
                self.node(part);
            }
        }
        Builder::unknown()
    }
}
