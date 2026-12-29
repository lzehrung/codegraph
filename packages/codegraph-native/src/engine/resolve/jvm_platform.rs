//! Only a written type argument tells us what a mutable collection contains. Stream
//! operations that cannot change that argument preserve it. A projection takes the
//! result of the function applied to each element, not the contents of another call.
use super::collections::{platform, Collections, Gives, Kind};
use super::jvm_members::Java;
use super::overloads::Overloads;
use super::*;
use crate::engine::facts::{name_in, Decl, List, Part};
use crate::engine::name::HashedSet;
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
fn among(name: Name, set: &str) -> bool {
    set.split_ascii_whitespace().any(|s| Name::new(s) == name)
}
static KINDS: LazyLock<HashedMap<Name, Kind>> = LazyLock::new(|| {
    let classes = [
        (Kind::List, "List ArrayList LinkedList Set HashSet LinkedHashSet TreeSet SortedSet NavigableSet"),
        (Kind::List, "Deque ArrayDeque Queue PriorityQueue"),
        (Kind::Lists, "Collection Iterable Iterator ListIterator Stream"),
        (Kind::Holder, "Optional"),
        (Kind::Map, "Map HashMap LinkedHashMap SortedMap NavigableMap TreeMap ConcurrentMap ConcurrentHashMap"),
        (Kind::Pair, "Entry"),
        (Kind::Function, "Function BiFunction Supplier"),
        (Kind::Test, "Predicate BiPredicate"),
        (Kind::Action, "Consumer BiConsumer"),
        (Kind::Comparison, "Comparator UnaryOperator BinaryOperator"),
    ];
    classes
        .into_iter()
        .flat_map(|(kind, names)| names.split_ascii_whitespace().map(move |n| (Name::new(n), kind)))
        .collect()
});

/// Only names from their defining package, never an arbitrary class called List.
pub(super) fn qualified_platform(path: TypePath, name: Name) -> bool {
    static PACKAGES: LazyLock<HashedMap<TypePath, &str>> = LazyLock::new(|| {
        "java.lang java.io java.nio.file java.nio.charset java.sql java.net java.util java.util.Map java.util.stream java.util.concurrent java.util.function".split_ascii_whitespace().map(|p|(crate::engine::facts::jvm::package_path(p),p)).collect()
    });
    PACKAGES.get(&path).is_some_and(|p| platform_type(p, name))
}
pub(super) fn platform_type(prefix: &str, name: Name) -> bool {
    let names=match prefix {
        "java.lang" => return LANG.contains(&name),
        "java.io" => "Serializable Closeable Flushable IOException File InputStream OutputStream Reader Writer InputStreamReader StringReader BufferedReader",
        "java.nio.file" => "Path Files",
        "java.nio.charset" => "Charset CharsetEncoder CharsetDecoder",
        "java.sql" => "ResultSet ResultSetMetaData SQLException",
        "java.net" => "URL URI",
        "junit.framework" => "TestCase",
        p if p.starts_with("org.springframework.data.") => "Repository JpaRepository CrudRepository ListCrudRepository PagingAndSortingRepository ReactiveCrudRepository MongoRepository",
        "java.util" => return among(name,"Objects Arrays Collections EnumSet UUID") || KINDS.contains_key(&name) && !among(name, "Iterable Entry Stream ConcurrentMap ConcurrentHashMap Function BiFunction Supplier Predicate BiPredicate Consumer BiConsumer UnaryOperator BinaryOperator"),
        "java.util.Map" => "Entry",
        "java.util.stream" => "Stream Collectors IntStream LongStream DoubleStream",
        "java.util.concurrent" => "ConcurrentMap ConcurrentHashMap",
        "java.util.function" => "Function BiFunction Supplier Predicate BiPredicate Consumer BiConsumer UnaryOperator BinaryOperator",
        _ => return false,
    };
    among(name, names)
}
static LANG: LazyLock<HashedSet<Name>> = LazyLock::new(|| {
    let basic="Object String StringBuilder StringBuffer System Appendable CharSequence Number Comparable Runnable AutoCloseable Iterable Cloneable Class Enum Exception RuntimeException Throwable";
    basic.split_ascii_whitespace().chain(NUMBERS.iter().map(|(_, boxed)| *boxed)).map(Name::new).collect()
});
pub(super) fn repository(origin: Origin) -> bool {
    matches!(origin,Origin::Named(n) if among(n,"Repository JpaRepository CrudRepository ListCrudRepository PagingAndSortingRepository ReactiveCrudRepository MongoRepository"))
}
pub(super) fn known_base(origin: Origin) -> bool {
    repository(origin)
        || matches!(origin,Origin::Named(name) if among(name,"TestCase List Object Comparable AutoCloseable Serializable Closeable Cloneable Iterable Iterator Supplier Runnable Flushable"))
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
impl Resolver<'_> {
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
        let text =
            among(*from, "String StringBuilder StringBuffer") && among(*to, "CharSequence Comparable Serializable");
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
        Some((*KINDS.get(name)?, args))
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
                    if matches!(value,Ty::Outside(Origin::Named(n)) if among(n,"Comparator Collectors")) {
                        let parent = |(_, term): (_, &Term)| {
                            let Term::Call { callee, args } = *term else { return None };
                            let outer = at.name(name_in(self.facts, callee)?);
                            if !among(outer.name, "collect sorted sort min max") {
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
                ("Stream", "of concat iterate generate empty", "Stream"),
                ("Optional", "of ofNullable empty", "Optional"),
                ("Collections", "singleton emptySet", "Set"),
                ("Collections", "singletonList emptyList unmodifiableList", "List"),
                ("Collections", "emptyMap", "Map"),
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
                if is("Collections", "emptyMap") {
                    return platform("Map", [Ty::Unknown, Ty::Unknown]);
                }
                if is("Stream", "concat") || is("Collections", "unmodifiableList") {
                    element = java.each(&element);
                    if is("Stream", "concat") && !element.is_same(&java.each(&arg(1))) {
                        return Ty::Unknown;
                    }
                } else if is("Stream", "generate") && values.len() == 1 {
                    return java.produced(Ty::Unknown, Gives::Results, &[at.at(values[0])]);
                } else if is("Arrays", "stream")
                    || matches!(element, Ty::Sequence(_)) && !is("Optional", "of ofNullable")
                {
                    element = java.each(&element)
                } else if !is("Stream", "iterate") && (1..values.len()).any(|n| !element.is_same(&arg(n))) {
                    return Ty::Unknown;
                }
                return platform(kind, [element]);
            }
            for (class, word) in [("IntStream", "int"), ("LongStream", "long"), ("DoubleStream", "double")] {
                if is(class, "range rangeClosed of empty iterate generate") {
                    return platform("Stream", [platform(word, [])]);
                }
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
            (Kind::Pair, [key, _]) if is("getKey") => key.clone(),
            (Kind::Pair, [_, value]) if is("getValue setValue") => value.clone(),
            (Kind::List | Kind::Lists | Kind::Holder, [item]) => {
                let each = item.clone();

                if is("collect") && args.range().len() == 1 {
                    let Term::Call { callee, args } = self.facts.terms[self.facts.list(args)[0]] else {
                        return Ty::Unknown;
                    };
                    let Some(factory) = name_in(self.facts, callee).map(|id| at.name(id)) else { return Ty::Unknown };
                    if !factory.of.is_some_and(|of|matches!(self.eval_value(at.at(of)),Ty::Outside(Origin::Named(n)) if n==Name::new("Collectors"))){return Ty::Unknown}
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
                    for (names, word) in
                        [("joining", "String"), ("counting summingLong", "Long"), ("summingInt", "Integer")]
                    {
                        if takes(names) {
                            return platform(word, []);
                        }
                    }
                    let given = at.list(args).collect::<Vec<_>>();
                    if takes("toMap toUnmodifiableMap") && given.len() >= 2 {
                        return java.produced(each, Gives::Map, &given);
                    }
                    if takes("groupingBy partitioningBy") && given.len() == 1 {
                        let k = if takes("partitioningBy") {
                            platform("Boolean", [])
                        } else {
                            java.each(&java.produced(Ty::Unknown, Gives::Results, &given))
                        };
                        return platform("Map", [k, platform("List", [each])]);
                    }
                }
                if is("count") {
                    return platform("long", []);
                }
                if is("isPresent isEmpty anyMatch allMatch noneMatch") {
                    return platform("boolean", []);
                }
                if is("toArray") {
                    return Ty::Sequence(Rc::new(if args.range().is_empty() {
                        platform("Object", [])
                    } else {
                        Ty::Unknown
                    }));
                }
                if is("sum average boxed summaryStatistics") {
                    let Ty::Outside(Origin::Named(n)) = each else { return Ty::Unknown };
                    let Some((i, _)) = primitive(n) else { return Ty::Unknown };
                    if is("boxed") {
                        return platform("Stream", [platform(NUMBERS[i].1, [])]);
                    }
                    if is("average") {
                        return platform("OptionalDouble", []);
                    }
                    if is("sum") {
                        return each;
                    }
                    return Ty::Outside(Origin::Closed);
                }
                for (names, ty) in [
                    ("mapToInt flatMapToInt", "int"),
                    ("mapToLong flatMapToLong asLongStream", "long"),
                    ("mapToDouble flatMapToDouble asDoubleStream", "double"),
                ] {
                    if is(names) {
                        return platform("Stream", [platform(ty, [])]);
                    }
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
