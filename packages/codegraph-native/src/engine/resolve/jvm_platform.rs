//! Only a written type argument tells us what a mutable collection contains. Stream
//! operations that cannot change that argument preserve it. A projection takes the
//! result of the function applied to each element, not the contents of another call.
use super::collections::{platform, Collections, Gives, Kind};
use super::jvm_members::Java;
use super::overloads::Overloads;
use super::*;
use crate::engine::facts::{name_in, Decl, List, Part};
use std::sync::LazyLock;

const NUMBERS: [(&str, &str); 8] = [
    ("boolean", "Boolean"),
    ("byte", "Byte"),
    ("short", "Short"),
    ("char", "Character"),
    ("int", "Integer"),
    ("long", "Long"),
    ("float", "Float"),
    ("double", "Double"),
];
pub(super) fn among(name: Name, set: &str) -> bool {
    set.split_ascii_whitespace().any(|s| Name::new(s) == name)
}
/// A simple name can have a Java package, a collection role in either language,
/// and a known contract as a base. None of those imply any of the others.
struct Library {
    package: &'static str,
    path: TypePath,
    java: Option<Kind>,
    kotlin: Option<Kind>,
    methods: Option<&'static str>,
}
const DATA: &str = "org.springframework.data.";
fn library(name: Name) -> Option<&'static Library> {
    static TABLE: LazyLock<HashedMap<Name, Library>> = LazyLock::new(|| {
        use Kind::*;
        let rows = [
            ("", "Any", None, Some(Any), None),
            ("", "Array MutableList MutableSet Sequence", None, Some(List), None),
            ("", "MutableMap", None, Some(Map), None),
            ("", "Int", None, Some(Number), None),
            ("", "Unit", None, Some(Value), None),
            ("", "Lazy", None, Some(Holder), None),
            ("", "Pair", None, Some(Pair), None),
            ("java.io", "Serializable", None, None, Some("")),
            ("java.io", "Closeable", None, None, Some("close")),
            ("java.io", "Flushable", None, None, Some("flush")),
            ("java.io", "BufferedReader File InputStream InputStreamReader OutputStream Reader StringReader", None, None, None),
            ("java.lang", "Iterable", Some(Lists), Some(Lists), Some("iterator spliterator forEach")),
            ("java.lang", "Byte Double Float Long Short", None, Some(Number), None),
            ("java.lang", "CharSequence String", None, Some(Text), None),
            ("java.lang", "Cloneable", None, Some(Value), Some("")),
            ("java.lang", "Comparable", None, Some(Value), Some("compareTo")),
            ("java.lang", "Boolean", None, Some(Value), None),
            ("java.lang", "Object", None, None, Some("")),
            ("java.lang", "Runnable", None, None, Some("run")),
            ("java.util.concurrent", "Callable", None, None, Some("call")),
            ("java.util", "Comparator", None, None, Some("compare equals reversed thenComparing thenComparingInt thenComparingLong thenComparingDouble")),
            ("java.lang", "AutoCloseable", None, None, Some("close")),
            ("java.lang", "Appendable Character Class Integer Number StringBuilder System", None, None, None),
            ("java.net", "URL", None, None, None),
            ("java.nio.channels", "ByteChannel", None, None, Some("read write close isOpen")),
            ("java.nio.charset", "Charset CharsetEncoder", None, None, None),
            ("java.nio.file", "Path", None, None, None),
            ("java.sql", "ResultSet ResultSetMetaData", None, None, None),
            ("java.util.function", "Consumer BiConsumer", Some(Action), None, None),
            ("java.util.function", "Supplier", Some(Function), None, Some("get")),
            ("java.util.function", "IntSupplier", None, None, Some("getAsInt")),
            ("java.util.function", "LongSupplier", None, None, Some("getAsLong")),
            ("java.util.function", "DoubleSupplier", None, None, Some("getAsDouble")),
            ("java.util.function", "BooleanSupplier", None, None, Some("getAsBoolean")),
            ("java.util.function", "Function BiFunction", Some(Function), None, None),
            ("java.util.function", "Predicate", Some(Test), None, None),
            ("java.util.Map", "Entry", Some(Pair), Some(Pair), None),
            ("java.util.stream", "Stream", Some(Lists), None, None),
            ("java.util.stream", "Collectors", None, None, None),
            ("java.util", "Optional", Some(Holder), None, None),
            ("java.util", "List", Some(List), Some(List), Some("add addAll clear contains containsAll get indexOf isEmpty iterator lastIndexOf listIterator of copyOf remove removeAll replaceAll retainAll set size sort spliterator subList toArray stream parallelStream forEach removeIf reversed getFirst getLast addFirst addLast removeFirst removeLast")),
            ("java.util", "ArrayList Set", Some(List), Some(List), None),
            ("java.util", "Collection", Some(Lists), Some(Lists), None),
            ("java.util", "Iterator", Some(Lists), None, Some("hasNext next remove forEachRemaining")),
            ("java.util", "Map HashMap LinkedHashMap", Some(Map), Some(Map), None),
            ("java.util", "Arrays Collections", None, None, None),
            (DATA, "JpaRepository Repository", None, None, Some("save saveAll findAll findById existsById findAllById count delete deleteAll deleteById deleteAllById flush saveAndFlush saveAllAndFlush getReferenceById getOne getById")),
        ];
        rows.into_iter()
            .flat_map(|(package, words, java, kotlin, methods)| {
                let path = crate::engine::facts::jvm::package_path(package);
                words
                    .split_ascii_whitespace()
                    .map(move |word| (Name::new(word), Library { package, path, java, kotlin, methods }))
            })
            .collect()
    });
    TABLE.get(&name)
}
pub(super) fn kotlin_kind(name: Name) -> Option<Kind> {
    library(name)?.kotlin
}
pub(super) fn qualified_platform(path: TypePath, name: Name) -> bool {
    package_of(name) == Some(path)
}
/// The package of a type that belongs to Java or a known library.
pub(super) fn package_of(name: Name) -> Option<TypePath> {
    library(name).filter(|ty| !ty.package.is_empty()).map(|ty| ty.path)
}
pub(super) fn platform_type(prefix: &str, name: Name) -> bool {
    library(name).is_some_and(|ty| {
        !ty.package.is_empty() && (ty.package == prefix || ty.package == DATA && prefix.starts_with(DATA))
    })
}
pub(super) fn known_base(origin: Origin) -> bool {
    matches!(origin, Origin::Named(name) if library(name).is_some_and(|ty| ty.methods.is_some()))
}
pub(super) fn required(origin: Origin, name: Name, text: &str) -> bool {
    let Origin::Named(interface) = origin else { return true };
    let Some(base) = library(interface) else { return true };
    if base.package == DATA && crate::engine::facts::jvm::property(text, crate::engine::facts::jvm::QUERIES).is_some() {
        return true;
    }
    object_method(name) || base.methods.is_none_or(|methods| among(name, methods))
}
pub(super) fn object_method(name: Name) -> bool {
    among(name, "toString hashCode equals wait notify notifyAll getClass clone finalize")
}
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Round {
    Strict,
    Boxed,
    Spread,
    Impossible,
}
fn primitive(name: Name) -> Option<(usize, bool)> {
    static KINDS: LazyLock<HashedMap<Name, (usize, bool)>> = LazyLock::new(|| {
        NUMBERS
            .iter()
            .enumerate()
            .flat_map(|(i, (one, two))| [(Name::new(one), (i, false)), (Name::new(two), (i, true))])
            .collect()
    });
    KINDS.get(&name).copied()
}
const KOTLIN_PRIMITIVES: [&str; 8] = ["Boolean", "Byte", "Short", "Char", "Int", "Long", "Float", "Double"];
pub(super) fn kotlin_primitive(name: Name) -> Option<Name> {
    let (index, boxed) = primitive(name)?;
    (!boxed).then(|| Name::new(KOTLIN_PRIMITIVES[index]))
}
impl<'g> Resolver<'g> {
    /// What a platform name gives, also behind `import java.io.File as Source`.
    pub(crate) fn jvm_outside(&self, at: Written<'g>, id: UseId, receiver: Option<&Ty<'g>>, given: &[Ty<'g>]) -> Ty<'g> {
        let shape = at.name(id);
        if let Some(ty @ Ty::Named { kind: DeclKind::Enum, .. }) = receiver {
            if shape.name == Name::new("entries") {
                return platform("List", [ty.clone()]);
            }
        }
        let known = if let crate::engine::facts::Bound::Import(import) = shape.bound { Some(at.import(import).1) } else { None };
        let name = if let Some(ImportKind::Named(name)) = known { name } else { shape.name };
        let ty = Ty::Outside(Origin::Named(self.java_spelling(at.file(), name)));
        if given.is_empty() {
            ty.type_name()
        } else {
            Ty::Applied(ty.into(), given.into()).type_name()
        }
    }
    pub(crate) fn java_spelling(&self, file: FileId, name: Name) -> Name {
        if self.facts.language != crate::engine::facts::Language::Java || !self.reads_kotlin(file) {
            return name;
        }
        if name == Name::new("Any") {
            return Name::new("Object");
        }
        KOTLIN_PRIMITIVES.iter().position(|word| Name::new(word) == name).map_or(name, |i| Name::new(NUMBERS[i].0))
    }
}
// A nullable Kotlin primitive crosses the boundary as its boxed type.
pub(super) fn boxed<'g>(ty: &Ty<'g>) -> Ty<'g> {
    if let Ty::Outside(Origin::Named(name)) = ty {
        if let Some((i, false)) = primitive(*name) {
            return Ty::Outside(Origin::Named(Name::new(NUMBERS[i].1)));
        }
    }
    ty.clone()
}
pub(super) fn conversion(value: &Ty, wanted: &Ty) -> Option<Round> {
    use Round::*;
    if let Ty::Pointer(inner) = wanted {
        return conversion(value, &boxed(inner));
    }
    if value.is_same(wanted) {
        return Some(Strict);
    }
    if matches!(value,Ty::Outside(Origin::Named(name)) if *name==Name::new("null")) {
        return match wanted {
            Ty::Unknown => None,
            Ty::Outside(Origin::Named(to)) if primitive(*to).is_some_and(|(_, boxed)| !boxed) => Some(Impossible),
            _ => Some(Strict),
        };
    }
    let Ty::Outside(Origin::Named(to)) = wanted else { return None };
    if *to == Name::new("Object") {
        return match value {
            Ty::Unknown => None,
            Ty::Outside(Origin::Named(name)) if primitive(*name).is_some_and(|(_, boxed)| !boxed) => Some(Boxed),
            _ => Some(Strict),
        };
    }
    let Ty::Outside(Origin::Named(from)) = value else { return None };
    let Some((a, boxed)) = primitive(*from) else {
        let text = among(*from, "String StringBuilder") && among(*to, "CharSequence Comparable Serializable");
        let reader = among(*from, "StringReader InputStreamReader BufferedReader") && *to == Name::new("Reader");
        if text || reader {
            return Some(Strict);
        }
        let value = primitive(*to).is_some()
            || among(*to, "String Reader InputStream File Path ResultSet ResultSetMetaData CharSequence");
        return value.then_some(Impossible);
    };
    if a > 0 && a != 3 && *to == Name::new("Number") {
        return Some(if boxed { Strict } else { Boxed });
    }
    let Some((b, wrap)) = primitive(*to) else {
        if among(*to, "Serializable Comparable") {
            return Some(if boxed { Strict } else { Boxed });
        }
        return Some(Impossible);
    };
    let widens = a > 0 && a < b && b != 3;
    Some(match (boxed, wrap) {
        (false, false) if widens => Strict,
        (true, false) if a == b || widens => Boxed,
        (false, true) if a == b => Boxed,
        _ => Impossible,
    })
}
impl<'g> Collections<'g> for Java<'_, 'g> {
    const SEQUENCE: &'static str = "Stream";
    const GROUP: &'static str = "List";
    const MAP: &'static str = "Map";
    const COUNT: &'static str = "long";
    const TRUTH: &'static str = "boolean";
    const PAIR: &'static str = "Entry";
    const ACTION: &'static str = "BiConsumer";
    const OBJECT: &'static str = "Object";
    fn kind<'t>(&self, ty: &'t Ty<'g>) -> Option<(Kind, &'t [Ty<'g>])> {
        let Ty::Applied(base, args) = ty else { return None };
        let Ty::Outside(Origin::Named(name)) = base.as_ref() else { return None };
        Some((library(*name)?.java?, args))
    }
    fn part(&self, of: &Ty<'g>, part: Part) -> Ty<'g> {
        if let Ty::Sequence(ty) = of {
            return ty.as_ref().clone();
        }
        let Some((kind, args)) = self.kind(of) else {
            if let Part::Nth(n) = part {
                if let Some(inputs) = self.inputs(of) {
                    return inputs.into_iter().nth(n as usize).unwrap_or(Ty::Unknown);
                }
            }
            return self.part_above(of, part);
        };
        self.held(kind, args, part).unwrap_or(Ty::Unknown)
    }
}

impl<'g> Java<'_, 'g> {
    /// Parameter types written on a functional interface, after substituting its type arguments.
    pub(super) fn inputs(&self, ty: &Ty<'g>) -> Option<Vec<Ty<'g>>> {
        if let Some((kind, args)) = self.kind(ty) {
            return match kind {
                Kind::Function => Some(args.split_last()?.1.to_vec()),
                Kind::Action | Kind::Test => Some(args.to_vec()),
                _ => None,
            };
        }
        let Ty::Named { kind: DeclKind::Interface, symbol, .. } = ty.clone().unapplied() else { return None };
        let item = self.item_of(symbol)?;
        let params = item.place.signature(item.signature?).params;
        Some(item.place.list(params).map(|at| self.for_owner(ty, &item, self.eval_value(at))).collect())
    }
}
impl<'g> Resolver<'g> {
    fn jvm_callee(&self, id: UseId) -> Option<crate::engine::tables::Item<'g>> {
        let found = self.resolve(id);
        match found {
            Resolution::Several(_) => self.item_of(self.first_target(found)?),
            _ => self.item_behind(found),
        }
    }
    pub(crate) fn jvm_element(&self, at: Written<'g>, of: &Ty<'g>, part: Part) -> Ty<'g> {
        let java = Java(self, Usage::Read);
        let ty = of.clone().value();
        if let (Part::Nth(i), Term::Name(id), true) = (part, at.term(), at.is_own()) {
            let name = at.name(id);
            if matches!(name.usage, Usage::Call(_)) {
                if let Some(item) = self.jvm_callee(id) {
                    return java.asked(id, &item, i as usize);
                }
                if let Some(receiver) = name.of {
                    let value = self.eval_value(at.at(receiver));
                    let on_elements =
                        "filter forEach forEachOrdered map flatMap peek anyMatch allMatch noneMatch ifPresent removeIf ifPresentOrElse takeWhile dropWhile replaceAll mapToInt mapToLong mapToDouble flatMapToInt flatMapToLong flatMapToDouble mapToObj mapMulti";
                    if matches!(value,Ty::Outside(Origin::Named(n)) if n == Name::new("Collectors")) {
                        let parent = |(_, term): (_, &Term)| {
                            let Term::Call { callee, args } = *term else { return None };
                            let outer = at.name(name_in(self.facts, callee)?);
                            if outer.name != Name::new("collect") {
                                return None;
                            }
                            let Term::Call { callee, .. } = self.facts.terms[*self.facts.list(args).first()?] else {
                                return None;
                            };
                            Some((name_in(self.facts, callee)?, outer.of?))
                        };
                        let parents = self
                            .memory
                            .jvm
                            .parents
                            .get_or_init(|| self.facts.terms.iter().filter_map(parent).collect());
                        if let Some(&source) = parents.get(&id) {
                            let collection = self.eval_value(at.at(source));
                            if matches!(java.kind(&collection), Some((Kind::List | Kind::Lists, _)))
                                && (i == 0 || i == 1 && among(name.name, "toMap toUnmodifiableMap"))
                            {
                                return platform("Consumer", [java.each(&collection)]);
                            }
                        }
                    }
                    match java.kind(&value) {
                        Some((Kind::Map, [k, _])) if among(name.name, "computeIfAbsent") => {
                            return platform("Consumer", [k.clone()])
                        }
                        Some((Kind::Map, [_, v])) if among(name.name, "merge") => {
                            return platform("BiConsumer", [v.clone(), v.clone()])
                        }
                        Some((Kind::Lists | Kind::List, [item])) if among(name.name, "reduce min max sorted sort") => {
                            return platform("BiConsumer", [item.clone(), item.clone()])
                        }
                        Some((Kind::Map, args)) if among(name.name, "forEach replaceAll compute computeIfPresent") => {
                            return platform("BiConsumer", args.iter().cloned())
                        }
                        Some((Kind::Lists | Kind::List | Kind::Holder, [item])) if among(name.name, on_elements) => {
                            return platform("Consumer", [item.clone()])
                        }
                        _ => {}
                    }
                }
                return Ty::Unknown;
            }
        }
        java.part(&ty, part)
    }
    pub(crate) fn jvm_called(&self, at: Written<'g>, callee: TermId, args: List) -> Ty<'g> {
        if !at.is_own() {
            return Ty::Unknown;
        }
        let Some(id) = name_in(self.facts, callee) else { return Ty::Unknown };
        let name = at.name(id);
        let java = Java(self, name.usage);
        if let Some(item) = self.jvm_callee(id) {
            if item.flags.has(Flags::CALLABLE) || item.kind == DeclKind::Variable && args.range().is_empty() {
                return self.eval_value(at.at(callee));
            }
            let result = java.result(id, &item);
            // Inferred arguments of a generic factory are not a written collection element.
            if item.type_parameters() != 0
                && java.kind(&result).is_some()
                && !matches!(at.at(callee).term(), Term::Applied { .. })
            {
                let written = item.signature.map(|sig| java.results(item.place, sig));
                if written.is_some_and(|ty| ty.is_generic()) {
                    return Ty::Unknown;
                }
            }
            return result;
        }
        let Some(receiver) = name.of else { return Ty::Unknown };
        let ty = self.eval_value(at.at(receiver));
        if matches!(ty, Ty::Named { kind: DeclKind::Enum, .. }) {
            if name.name == Name::new("values") && args.range().is_empty() {
                return Ty::Sequence(Rc::new(ty));
            }
            if name.name == Name::new("valueOf") && args.range().len() == 1 {
                return ty;
            }
        }
        if let Ty::Outside(Origin::Named(owner)) = &ty {
            let is = |class: &str, methods: &str| *owner == Name::new(class) && among(name.name, methods);

            // On the factory expression itself the arguments are still in view.
            // Never carry a guess about the contents across a variable declaration.
            let values = self.facts.list(args);
            let arg = |n: usize| values.get(n).map_or(Ty::Unknown, |term| self.eval_value(at.at(*term)));
            let factories = [
                ("Arrays", "stream", "Stream"),
                ("Arrays", "asList", "List"),
                ("List", "of", "List"),
                ("Set", "of", "Set"),
                ("Map", "of", "Map"),
                ("Stream", "of", "Stream"),
                ("Optional", "of ofNullable empty", "Optional"),
                ("Collections", "singleton emptySet", "Set"),
                ("Collections", "singletonList emptyList unmodifiableList", "List"),
            ];
            if let Some((_, _, kind)) = factories.into_iter().find(|(owner, names, _)| is(owner, names)) {
                let inferred = |d: &Decl| {
                    let Typing::Value(term) = d.typing else { return None };
                    let Term::Call { callee, .. } = self.facts.terms[term] else { return None };
                    name_in(self.facts, callee)
                };
                let assigned = self
                    .memory
                    .jvm
                    .assigned
                    .get_or_init(|| self.facts.decls.iter().filter_map(|(_, d)| inferred(d)).collect());
                if assigned.contains(&id) {
                    return Ty::Unknown;
                }
                let mut element = arg(0);
                if is("Map", "of") {
                    return if values.len() <= 2 { platform("Map", [element, arg(1)]) } else { Ty::Unknown };
                }
                if is("Collections", "unmodifiableList")
                    || is("Arrays", "stream")
                    || matches!(element, Ty::Sequence(_)) && !is("Optional", "of ofNullable")
                {
                    element = java.each(&element);
                } else if (1..values.len()).any(|n| !element.is_same(&arg(n))) {
                    return Ty::Unknown;
                }
                return platform(kind, [element]);
            }
            for (class, names, word) in [
                ("System", "lineSeparator", "String"),
                ("StringBuilder", "substring toString", "String"),
                ("String", "substring trim strip", "String"),
                ("File", "toPath", "Path"),
                ("ResultSet", "getMetaData", "ResultSetMetaData"),
            ] {
                if is(class, names) {
                    return platform(word, []);
                }
            }
            if name.name == Name::new("valueOf") && (primitive(*owner).is_some() || *owner == Name::new("String")) {
                return ty;
            }
            if let Some((at, true)) = primitive(*owner) {
                let (word, _) = NUMBERS[at];
                if name.name == Name::new(&format!("{word}Value")) {
                    return platform(word, []);
                }
            }
        }
        let Some((kind, args_of)) = java.kind(&ty) else { return Ty::Unknown };
        let is = |set: &str| among(name.name, set);
        match (kind, args_of) {
            (Kind::Map, _) if is("remove") && args.range().len() == 2 || is("replace") && args.range().len() == 3 => {
                platform("boolean", [])
            }
            (Kind::Map, [_, value])
                if is(
                    "get getOrDefault remove put putIfAbsent replace computeIfAbsent computeIfPresent compute merge",
                ) =>
            {
                value.clone()
            }
            (Kind::Map, [_, value]) if is("values") => platform("Collection", [value.clone()]),
            (Kind::Map, [key, _]) if is("keySet") => platform("Set", [key.clone()]),
            (Kind::Map, _) if is("entrySet") => platform("Set", [java.each(&ty)]),
            (Kind::Function, [result]) if is("get") && args.range().is_empty() => result.clone(),
            (Kind::Pair, [key, _]) if is("getKey") => key.clone(),
            (Kind::Pair, [_, value]) if is("getValue setValue") => value.clone(),
            (Kind::List | Kind::Lists | Kind::Holder, [item]) => {
                let each = item.clone();

                if is("collect") && args.range().len() == 1 {
                    let Term::Call { callee, .. } = self.facts.terms[self.facts.list(args)[0]] else {
                        return Ty::Unknown;
                    };
                    let Some(factory) = name_in(self.facts, callee).map(|id| at.name(id)) else { return Ty::Unknown };
                    let Some(owner) = factory.of else { return Ty::Unknown };
                    if !matches!(self.eval_value(at.at(owner)), Ty::Outside(Origin::Named(n)) if n == Name::new("Collectors"))
                    {
                        return Ty::Unknown;
                    }
                    let takes = |names| among(factory.name, names);
                    if takes("toList toUnmodifiableList") {
                        return platform("List", [each]);
                    }
                    if takes("toCollection") {
                        return platform("Collection", [each]);
                    }
                    if takes("toSet toUnmodifiableSet") {
                        return platform("Set", [each]);
                    }
                }
                if is("count") {
                    return platform("long", []);
                }
                if is("isPresent isEmpty anyMatch allMatch noneMatch") {
                    return platform("boolean", []);
                }
                let element = "get next previous poll pop pollFirst pollLast removeFirst removeLast getFirst getLast orElse orElseGet orElseThrow element set";
                if is("reduce") && args.range().len() == 2 || is(element) || is("peek") && args.range().is_empty() {
                    return each;
                }
                for (methods, word) in [
                    ("iterator listIterator", "Iterator"),
                    ("stream parallelStream", "Stream"),
                    ("toList subList", "List"),
                    ("findFirst findAny max min reduce", "Optional"),
                ] {
                    if is(methods) {
                        return platform(word, [each]);
                    }
                }
                if is("or sequential parallel unordered distinct filter sorted peek limit skip takeWhile dropWhile") {
                    return ty;
                }
                if is("map flatMap mapToObj") && args.range().len() == 1 {
                    let gives = if is("flatMap") { Gives::Inner } else { Gives::Results };
                    let given = at.at(self.facts.list(args)[0]);
                    let result = java.produced(each, gives, &[given]);
                    if kind == Kind::Holder {
                        return platform("Optional", [java.each(&result)]);
                    }
                    return result;
                }
                Ty::Unknown
            }
            _ => Ty::Unknown,
        }
    }
}
