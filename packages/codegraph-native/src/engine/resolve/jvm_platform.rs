//! Only a written type argument tells us what a mutable collection contains. Stream
//! operations that cannot change that argument preserve it. A projection takes the
//! result of the function applied to each element, not the contents of another call.
use super::collections::{platform, Collections, Gives, Kind};
use super::jvm_members::Java;
use super::overloads::Overloads;
use super::*;
use crate::engine::facts::{name_in, List, Part};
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
        "java.util.stream" => "Stream",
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
pub(super) fn conversion(value: &Ty, wanted: &Ty) -> Option<Round> {
    use Round::*;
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
                        "filter forEach forEachOrdered map flatMap peek anyMatch allMatch noneMatch ifPresent removeIf";
                    match java.kind(&value) {
                        Some((Kind::Map, args)) if among(name.name, "forEach replaceAll") => {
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
            if item.flags.has(Flags::CALLABLE) {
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
            if is("System", "lineSeparator")
                || is("StringBuilder", "substring toString")
                || is("String", "substring trim strip")
            {
                return platform("String", []);
            }
            if is("File", "toPath") {
                return platform("Path", []);
            }
            if is("ResultSet", "getMetaData") {
                return platform("ResultSetMetaData", []);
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
            (Kind::Map, [_, value]) if is("get getOrDefault remove put putIfAbsent replace") => value.clone(),
            (Kind::Map, [_, value]) if is("values") => platform("Collection", [value.clone()]),
            (Kind::Map, [key, _]) if is("keySet") => platform("Set", [key.clone()]),
            (Kind::Map, _) if is("entrySet") => platform("Set", [java.each(&ty)]),
            (Kind::Pair, [key, _]) if is("getKey") => key.clone(),
            (Kind::Pair, [_, value]) if is("getValue setValue") => value.clone(),
            (Kind::List | Kind::Lists | Kind::Holder, [item]) => {
                let each = item.clone();
                let element = "get next previous poll pop pollFirst pollLast removeFirst removeLast getFirst getLast orElse orElseGet orElseThrow element set";
                if is(element) || is("peek") && args.range().is_empty() {
                    return each;
                }
                if is("iterator listIterator") {
                    return platform("Iterator", [each]);
                }
                if is("stream parallelStream") {
                    return platform("Stream", [each]);
                }
                if is("toList subList") {
                    return platform("List", [each]);
                }
                if is("findFirst findAny max min") {
                    return platform("Optional", [each]);
                }
                if is("sequential parallel unordered distinct filter sorted peek limit skip takeWhile dropWhile") {
                    return ty;
                }
                if is("map flatMap") && args.range().len() == 1 {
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
