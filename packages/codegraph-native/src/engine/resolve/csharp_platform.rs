//! What C# knows about the types of its platform: which of them hold values of another type, what a function type takes,
//! and what the methods of every sequence give. What a type of a package that is not listed here was given is lost behind
//! it, and so is what a call there got from the project.

use std::sync::LazyLock;

use super::csharp_members::Fit;
use super::*;
use crate::engine::facts::csharp::{CONSTRUCTOR, CONVERSION, INDEXER};
use crate::engine::facts::{name_in, DeclKind, List, Part, SignatureId};
use crate::engine::name::HashedSet;
use crate::engine::tables::Item;

/// What is known about a type by its name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    /// Anything can stand for it.
    Any,
    /// Another number can stand for it in some places.
    Number,
    /// No value of another type of the platform can.
    Value,
    Text,
    /// Holds many values of the type that it was given.
    List,
    /// What every list is.
    Lists,
    Map,
    Pair,
    /// Holds many values of the second type.
    Group,
    /// Holds one value.
    Holder,
    /// A function that takes all types but the last, which it gives back.
    Function,
    /// A function that takes all types that it was given.
    Action,
    /// The same with a truth value to give back.
    Test,
    /// A function that takes two values of the type.
    Comparison,
    /// A function that takes whoever calls it and a value of the type.
    Handler,
    /// Stands for the function type that it was given.
    Quoted,
}

/// Their names, with the number of the types that they are given.
const KINDS: [(Kind, &str); 16] = [
    (Kind::Any, "object"),
    (Kind::Number, "byte char decimal double float int long nint nuint sbyte short uint ulong ushort"),
    (Kind::Value, "DateOnly DateTime DateTimeOffset Guid TimeOnly TimeSpan bool"),
    (Kind::Text, "string"),
    (
        Kind::List,
        "BlockingCollection`1 Collection`1 ConcurrentBag`1 ConcurrentQueue`1 ConcurrentStack`1 DbSet`1 FrozenSet`1 \
        HashSet`1 ImmutableArray`1 ImmutableHashSet`1 ImmutableList`1 LinkedList`1 List`1 ObservableCollection`1 \
        Queue`1 ReadOnlyCollection`1 ReadOnlySpan`1 SortedSet`1 Span`1 Stack`1",
    ),
    (
        Kind::Lists,
        "IAsyncEnumerable`1 ICollection`1 IEnumerable`1 IList`1 IOrderedEnumerable`1 IOrderedQueryable`1 IQueryable`1 \
        IReadOnlyCollection`1 IReadOnlyList`1 IReadOnlySet`1 ISet`1",
    ),
    (
        Kind::Map,
        "ConcurrentDictionary`2 Dictionary`2 FrozenDictionary`2 IDictionary`2 IReadOnlyDictionary`2 \
        ImmutableDictionary`2 ReadOnlyDictionary`2 SortedDictionary`2 SortedList`2",
    ),
    (Kind::Pair, "KeyValuePair`2"),
    (Kind::Group, "IGrouping`2"),
    (Kind::Holder, "Lazy`1 Task`1 ValueTask`1 Nullable`1"),
    (Kind::Function, "Func`1 Func`2 Func`3 Func`4 Func`5 Func`6 Converter`2"),
    (Kind::Action, "Action Action`1 Action`2 Action`3 Action`4 Action`5"),
    (Kind::Test, "Predicate`1"),
    (Kind::Comparison, "Comparison`1"),
    (Kind::Handler, "EventHandler`1"),
    (Kind::Quoted, "Expression`1"),
];

/// Those that hold others and are values themselves.
const VALUES: [&str; 5] = ["ImmutableArray`1", "Nullable`1", "ReadOnlySpan`1", "Span`1", "ValueTask`1"];

/// The bits of the whole numbers, and whether they go below zero.
const WHOLE: [(&str, u8, bool); 9] = [
    ("byte", 8, false),
    ("char", 16, false),
    ("int", 32, true),
    ("long", 64, true),
    ("sbyte", 8, true),
    ("short", 16, true),
    ("uint", 32, false),
    ("ulong", 64, false),
    ("ushort", 16, false),
];

/// The other names of the types that are words of the language.
const WORDS: [(&str, &str); 16] = [
    ("Boolean", "bool"),
    ("Byte", "byte"),
    ("Char", "char"),
    ("Decimal", "decimal"),
    ("Double", "double"),
    ("Int16", "short"),
    ("Int32", "int"),
    ("Int64", "long"),
    ("IntPtr", "nint"),
    ("Object", "object"),
    ("SByte", "sbyte"),
    ("Single", "float"),
    ("String", "string"),
    ("UInt16", "ushort"),
    ("UInt32", "uint"),
    ("UInt64", "ulong"),
];

/// What a text, a number or a date gives of its own type, and so does the type itself: `text.Trim()`, `DateTime.Now`.
const SAME: &str =
    "Add AddDays AddHours AddMilliseconds AddMinutes AddMonths AddSeconds AddYears Concat Empty Format Insert Join \
    MaxValue MinValue NewGuid Now PadLeft PadRight Parse Remove Replace Substring ToLower ToLowerInvariant ToUpper \
    ToUpperInvariant Today Trim TrimEnd TrimStart UtcNow Zero";

/// The numbers that they give.
const COUNTS: &str = "CompareTo Day DayOfYear Hour IndexOf LastIndexOf Length Millisecond Minute Month Second Year";

/// What a method of a type gives for the type that it is given: a value of it, many, or an array.
const MAKERS: [(&str, &str, Gives); 7] = [
    ("Activator", "CreateInstance", Gives::One),
    ("Array", "Empty", Gives::Array),
    ("Enum", "GetValues", Gives::Array),
    ("Enum", "Parse", Gives::One),
    ("Enumerable", "Empty", Gives::All),
    ("JsonConvert", "DeserializeObject", Gives::One),
    ("JsonSerializer", "Deserialize", Gives::One),
];

/// Types that are one of the plain type of their name, whatever they are given.
const PLAIN: [(&str, &str); 3] = [("IEnumerable`1", "IEnumerable"), ("ILogger`1", "ILogger"), ("Task`1", "Task")];

/// Whatever the collections have themselves, one or the other. A function of the project never runs in place of these.
const OF_COLLECTIONS: &str =
    "Add AddAfter AddBefore AddFirst AddLast AddOrUpdate AddRange As AsMemory AsReadOnly AsSpan BinarySearch \
    BoundedCapacity Capacity CastArray Clear Clone Comparer CompleteAdding Contains ContainsKey ContainsValue \
    ConvertAll CopyTo Count CreateOrderedEnumerable Dequeue Dispose ElementType Enqueue EnsureCapacity Except \
    ExceptWith Exists Expression Fill Find FindAll FindIndex FindLast FindLastIndex First ForEach GetAlternateLookup \
    GetAsyncEnumerator GetConsumingEnumerable GetEnumerator GetKeyAtIndex GetLength GetLongLength GetLowerBound \
    GetObjectData GetOrAdd GetPinnableReference GetRange GetUpperBound GetValue GetValueAtIndex GetValueRefOrNullRef \
    GetViewBetween IndexOf IndexOfKey IndexOfValue Initialize Insert InsertRange Intersect IntersectWith \
    IsAddingCompleted IsCompleted IsDefault IsDefaultOrEmpty IsEmpty IsFixedSize IsProperSubsetOf IsProperSupersetOf \
    IsReadOnly IsSubsetOf IsSupersetOf IsSynchronized ItemRef Items Key KeyComparer Keys Last LastIndexOf Length \
    LongLength Max Min Move OfType OnDeserialization Overlaps Peek Pop Provider Push PushRange Rank Remove RemoveAll \
    RemoveAt RemoveFirst RemoveLast RemoveRange RemoveWhere Replace Reverse SetEquals SetItem SetItems SetValue \
    SetValueAtIndex Slice Sort SymmetricExcept SymmetricExceptWith SyncRoot Take ToArray ToBuilder TrimExcess \
    TrueForAll TryAdd TryCopyTo TryDequeue TryGetAlternateLookup TryGetKey TryGetValue TryPeek TryPop TryPopRange \
    TryRemove TryTake TryUpdate Union UnionWith ValueComparer Values WithComparer WithComparers";

/// What texts, numbers and dates have besides that and besides what every sequence has.
const OF_BASICS: &str =
    "AddTicks CompareTo Date DateTime Day DayNumber DayOfWeek DayOfYear Days Deconstruct Divide Duration EndsWith \
    EnumerateRunes GetDateTimeFormats GetTypeCode Hour Hours IsDaylightSavingTime IsNormalized Kind LocalDateTime \
    Microsecond Microseconds Millisecond Milliseconds Minute Minutes Month Multiply Nanosecond Nanoseconds Negate \
    Normalize Offset PadLeft PadRight ReplaceLineEndings Second Seconds Split StartsWith Substring Subtract Ticks \
    TimeOfDay ToBinary ToByteArray ToCharArray ToDateTime ToFileTime ToFileTimeUtc ToLocalTime ToLongDateString \
    ToLongTimeString ToLower ToLowerInvariant ToOADate ToOffset ToShortDateString ToShortTimeString ToTimeSpan \
    ToUniversalTime ToUnixTimeMilliseconds ToUnixTimeSeconds ToUpper ToUpperInvariant TotalDays TotalHours \
    TotalMicroseconds TotalMilliseconds TotalMinutes TotalNanoseconds TotalOffsetMinutes TotalSeconds Trim TrimEnd \
    TrimStart TryFormat TryWriteBytes UtcDateTime UtcTicks Variant Version Year";

/// Interfaces of the platform, and all that they ask for.
const ASKED: [(&str, &str); 18] = [
    ("IAsyncDisposable", "DisposeAsync"),
    ("IAsyncEnumerable`1", "GetAsyncEnumerator"),
    ("ICloneable", "Clone"),
    ("IComparable IComparable`1", "CompareTo"),
    ("IComparer IComparer`1", "Compare"),
    ("ICustomFormatter", "Format"),
    ("IDisposable", "Dispose"),
    ("ICollection IDictionary IList", OF_COLLECTIONS),
    ("IEnumerable", "GetEnumerator"),
    ("IEnumerator IEnumerator`1", "Current Dispose MoveNext Reset"),
    ("IEqualityComparer IEqualityComparer`1 IEquatable`1", "Equals GetHashCode"),
    ("IFormatProvider", "GetFormat"),
    ("IFormattable ISpanFormattable", "ToString TryFormat"),
    ("INotifyPropertyChanged", "PropertyChanged"),
    ("IObservable`1 IObserver`1", "OnCompleted OnError OnNext Subscribe"),
    ("IParsable`1 ISpanParsable`1", "Parse TryParse"),
    ("IProgress`1", "Report"),
    ("IServiceProvider", "GetService"),
];

/// Classes of the platform that find nothing below them by its name.
const HARMLESS: &str =
    "ApplicationException ArgumentException ArgumentNullException ArgumentOutOfRangeException Attribute Comparer`1 \
    EqualityComparer`1 EventArgs Exception FormatException IOException InvalidOperationException NotSupportedException \
    SystemException object";

/// What a method of every sequence gives back.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Gives {
    /// A sequence of the same values.
    All,
    /// One of them.
    One,
    Truth,
    Count,
    /// A sequence of what the function that it takes gives.
    Results,
    /// A sequence of what is in the sequences that the function gives.
    Inner,
    /// Sequences of the values, each with what the function gives for it.
    Groups,
    /// The values, or what the second function gives for each, by what the first one gives.
    Map,
    Array,
    /// Something else. The function that it takes gets the values all the same.
    Other,
}

/// Each can end in `Async`, and is then a promise of the same.
const METHODS: [(Gives, &str); 9] = [
    (Gives::All, "Append AsEnumerable AsNoTracking AsQueryable Concat DefaultIfEmpty Distinct DistinctBy Except FindAll Include \
        Intersect OrderBy OrderByDescending Prepend Reverse Skip SkipLast SkipWhile Take TakeLast TakeWhile ThenBy \
        ThenByDescending ToArray ToFrozenSet ToHashSet ToImmutableArray ToImmutableList ToList Union Where"),
    (Gives::One, "Dequeue ElementAt ElementAtOrDefault Find FindLast First FirstOrDefault Last LastOrDefault MaxBy MinBy Peek \
        Pop Single SingleOrDefault"),
    (Gives::Truth, "All Any Contains Exists Remove TrueForAll"),
    (Gives::Count, "Count FindIndex IndexOf RemoveAll"),
    (Gives::Results, "ConvertAll Select"),
    (Gives::Inner, "SelectMany"),
    (Gives::Groups, "GroupBy"),
    (Gives::Other, "Average ForEach LongCount Max Min Sum ToLookup"),
    (Gives::Map, "ToDictionary ToFrozenDictionary ToImmutableDictionary"),
];

/// Besides the types above: types of the platform that never look for the name of a member, whatever they are given, and
/// such functions.
const NAMELESS: &str =
    "Aggregate AggregateBy ArgumentException ArgumentNullException ArgumentOutOfRangeException Array Cast Chunk Comparer`1 \
    Console CountBy Debug Enumerable EqualityComparer`1 ExceptBy GC GroupJoin HasFlag HashCode IComparable`1 IComparer`1 \
    IEnumerator`1 IEqualityComparer`1 IEquatable`1 ILookup`2 IParsable`1 ISpanParsable`1 Interlocked IntersectBy Invoke Join \
    KeyValuePair Math Order OrderDescending ReferenceEquals SequenceEqual Task Tuple UnionBy Volatile WeakReference`1 Zip \
    string";
static NAMELESS_WORDS: LazyLock<HashedSet<Name>> = LazyLock::new(|| {
    // A database also makes objects.
    let kinds = KINDS.iter().flat_map(|(_, names)| names.split(' ')).filter(|name| *name != "DbSet`1");
    kinds.chain(NAMELESS.split(' ')).map(Name::new).collect()
});
static KIND_OF: LazyLock<HashedMap<Name, Kind>> = LazyLock::new(|| {
    KINDS.iter().flat_map(|(kind, names)| names.split(' ').map(|name| (Name::new(name), *kind))).collect()
});
static METHOD_OF: LazyLock<HashedMap<Name, (Gives, bool)>> = LazyLock::new(|| {
    let each = METHODS.iter().flat_map(|(gives, names)| names.split(' ').map(move |name| (*gives, name)));
    each.flat_map(|(gives, name)| {
        [(Name::new(name), (gives, false)), (Name::new(&format!("{name}Async")), (gives, true))]
    })
    .collect()
});
static WORD_OF: LazyLock<HashedMap<Name, Name>> =
    LazyLock::new(|| WORDS.map(|(name, word)| (Name::new(name), Name::new(word))).into_iter().collect());
static ANY_VALUE: LazyLock<Name> = LazyLock::new(|| Name::new("struct"));
/// The methods that every value has.
pub(super) static OF_OBJECT: LazyLock<HashedSet<Name>> = LazyLock::new(|| {
    ["Equals", "GetHashCode", "GetType", "MemberwiseClone", "ToString"].map(Name::new).into_iter().collect()
});

static ITEMS_OF_COLLECTIONS: LazyLock<HashedSet<Name>> =
    LazyLock::new(|| OF_COLLECTIONS.split(' ').map(Name::new).collect());

fn is(name: Name, words: &[&str]) -> bool {
    words.iter().any(|word| Name::new(word) == name)
}

fn is_among(name: Name, words: &str) -> bool {
    words.split(' ').any(|word| Name::new(word) == name)
}

/// Whether a number can stand where another type of number is asked for.
fn number_fit(value: Name, wanted: Name) -> Fit {
    let whole =
        |name| WHOLE.iter().find(|(word, ..)| Name::new(word) == name).map(|(_, bits, is_signed)| (*bits, *is_signed));
    let fits = match (whole(value), whole(wanted)) {
        _ if is(value, &["nint", "nuint"]) || is(wanted, &["nint", "nuint"]) => return Fit::Unknown,
        _ if is(wanted, &["char"]) => false,
        (Some((bits, is_signed)), Some((others, is_other))) => {
            let is_wider = bits < others && (is_other || !is_signed);
            // `1` can stand for a smaller one, but no variable can.
            if !is_wider && is(value, &["int", "long"]) && (bits == 32 || !is_other) {
                return Fit::Unknown;
            }
            is_wider
        }
        (Some(_), None) => true,
        (None, _) => is(value, &["float"]) && is(wanted, &["double"]),
    };
    if fits {
        Fit::Yes
    } else {
        Fit::No
    }
}

/// A type of the platform with a name, for these types.
fn platform<'g>(name: &str, given: impl IntoIterator<Item = Ty<'g>>) -> Ty<'g> {
    let of = Ty::Outside(Origin::Named(Name::new(name)));
    let given: Rc<[_]> = given.into_iter().collect();
    if given.is_empty() {
        of
    } else {
        Ty::Applied(Rc::new(of), given)
    }
}

/// What is known about a type, and the types that it was given.
fn kind<'t, 'g>(ty: &'t Ty<'g>) -> Option<(Kind, &'t [Ty<'g>])> {
    let (of, given) = if let Ty::Applied(of, given) = ty { (of.as_ref(), &given[..]) } else { (ty, &[][..]) };
    let Ty::Outside(Origin::Named(name)) = of else { return None };
    Some((*KIND_OF.get(name)?, given))
}

/// What nobody knows about something from a package, unless nothing of the project can be behind it.
fn lost_in<'g>(ty: &Ty<'g>) -> Ty<'g> {
    if ty.touches_project() {
        Ty::Unknown
    } else {
        Ty::Outside(Origin::Closed)
    }
}

/// Whether a type of the platform is a collection without a member of this name.
pub(super) fn is_collection_without(ty: &Ty, name: Name) -> bool {
    let is_one = matches!(ty, Ty::Sequence(_))
        || matches!(kind(ty), Some((Kind::List | Kind::Lists | Kind::Map | Kind::Group, _)));
    is_one && !OF_OBJECT.contains(&name) && !ITEMS_OF_COLLECTIONS.contains(&name)
}

/// Whether a text, a number, a date or whatever is only known as an object can have a member of the name. Nothing for any
/// other type.
pub(super) fn basic_has(ty: &Ty, name: Name) -> Option<bool> {
    let is_sequence = match kind(ty)?.0 {
        Kind::Any | Kind::Text => METHOD_OF.contains_key(&name) || is_among(name, OF_COLLECTIONS),
        Kind::Number | Kind::Value => false,
        _ => return None,
    };
    Some(is_sequence || OF_OBJECT.contains(&name) || is_among(name, OF_BASICS))
}

/// Whether an interface from outside can ask for a member of the name. One that is not listed can ask for any.
pub(super) fn can_ask(interface: Option<Name>, name: Name) -> bool {
    let Some(interface) = interface else { return true };
    if matches!(KIND_OF.get(&interface), Some(Kind::Lists | Kind::Map)) {
        return ITEMS_OF_COLLECTIONS.contains(&name);
    }
    let known = ASKED.iter().find(|(names, _)| is_among(interface, names));
    known.is_none_or(|(_, members)| is_among(name, members))
}

/// Whether a type from outside never looks for the name of a member, neither of what it is given nor of a class below it.
pub(super) fn is_nameless(origin: Origin) -> bool {
    is_harmless(origin) || matches!(origin, Origin::Named(name) if NAMELESS_WORDS.contains(&name))
}

/// Whether nothing looks for the members of the classes below this one by their names.
pub(super) fn is_harmless(origin: Origin) -> bool {
    matches!(origin, Origin::Named(name) if is_among(name, HARMLESS))
}

/// What a function type of the platform gives back, and what it takes.
pub(super) fn function_type<'t, 'g>(ty: &'t Ty<'g>) -> Option<(&'t Ty<'g>, &'t [Ty<'g>])> {
    match kind(ty)? {
        (Kind::Function, given) => given.split_last(),
        (Kind::Quoted, [of]) => function_type(of),
        _ => None,
    }
}

/// How many values a function type of the platform takes. Nothing for any other type.
fn taken_count(ty: &Ty) -> Option<usize> {
    let (kind, given) = kind(ty)?;
    match kind {
        Kind::Function => given.len().checked_sub(1),
        Kind::Action => Some(given.len()),
        Kind::Test => Some(1),
        Kind::Comparison | Kind::Handler => Some(2),
        Kind::Quoted => taken_count(given.first()?),
        _ => None,
    }
}

impl<'g> Resolver<'g> {
    /// A type without its `?`, which only makes another type of a value type.
    pub(super) fn csharp_plain(&self, ty: &Ty<'g>) -> Ty<'g> {
        match ty {
            // `Box<int>`, where nobody knows what `Box` is.
            Ty::Applied(of, _) if matches!(**of, Ty::Unknown) => Ty::Unknown,
            Ty::Pointer(of) if matches!(**of, Ty::Unknown | Ty::Plain) || self.is_value_type(of) == Some(false) => {
                self.csharp_plain(of)
            }
            ty => ty.clone(),
        }
    }

    /// Nothing if nobody knows it.
    fn is_value_type(&self, ty: &Ty<'g>) -> Option<bool> {
        match ty {
            Ty::Named { kind: DeclKind::Enum, .. } => Some(true),
            Ty::Named { symbol, .. } | Ty::Inline(_, Some(symbol)) => {
                Some(self.item_of(*symbol)?.flags.has(Flags::VALUE_TYPE))
            }
            Ty::Inline(_, None) | Ty::Sequence(_) | Ty::Function(..) => Some(false),
            Ty::Applied(of, _) if matches!(**of, Ty::Sequence(_) | Ty::Inline(_, None)) => Some(true),
            Ty::Outside(Origin::Named(name)) => match kind(ty)?.0 {
                Kind::Number | Kind::Value | Kind::Pair => Some(true),
                Kind::List | Kind::Holder => Some(is(*name, &VALUES)),
                _ => Some(false),
            },
            Ty::Applied(of, _) => self.is_value_type(of),
            Ty::Pointer(_) => Some(true),
            _ => None,
        }
    }

    /// The types directly above one, for the types that it was given itself.
    pub(super) fn csharp_above(&self, ty: &Ty<'g>) -> Vec<Ty<'g>> {
        let (of, given) = if let Ty::Applied(of, given) = ty { (of.as_ref(), Some(given)) } else { (ty, None) };
        let Some((key, symbol)) = of.thing() else { return Vec::new() };
        let first = || symbol.and_then(|symbol| self.item_of(symbol)).map(|item| item.first_type_parameter());
        let given: Vec<_> = given.and_then(|given| Some((first()?, given.clone()))).into_iter().collect();
        let bases = self.bases(key).into_iter().filter(|base| base.kind != BaseKind::Embeds);
        bases.map(|base| self.eval_value(base.written).with_each(&given)).collect()
    }

    /// Whether a value of a type can stand where another one is asked for. What stands before a dot is not converted.
    pub(super) fn csharp_takes(&self, value: &Ty<'g>, wanted: &Ty<'g>, is_receiver: bool) -> Fit {
        let (value, wanted) = (&self.csharp_plain(value), &self.csharp_plain(wanted));
        if self.is_one_type(value, wanted) {
            return Fit::Same;
        }
        // `where T : struct`
        if matches!(wanted, Ty::Outside(Origin::Named(name)) if *name == *ANY_VALUE) {
            return self
                .is_value_type(value)
                .map_or(Fit::Unknown, |is_value| if is_value { Fit::Yes } else { Fit::No });
        }
        let unless = |is_no: bool| if is_no { Fit::No } else { Fit::Unknown };
        let is_basic = |ty: &Ty| matches!(kind(ty), Some((Kind::Number | Kind::Value | Kind::Text, _)));
        match (value, wanted) {
            (Ty::Unknown | Ty::Function(..), _) | (_, Ty::Unknown | Ty::Parameter { .. }) => Fit::Unknown,
            (_, wanted) if matches!(kind(wanted), Some((Kind::Any, _))) => Fit::Yes,
            (Ty::Plain, Ty::Pointer(_)) => Fit::Yes,
            (Ty::Plain, wanted) => match self.is_value_type(wanted) {
                Some(is_value) => {
                    if is_value {
                        Fit::No
                    } else {
                        Fit::Yes
                    }
                }
                None => Fit::Unknown,
            },
            (Ty::Parameter { constraint, .. }, wanted) => {
                self.csharp_takes(constraint, wanted, is_receiver).clamp(Fit::Unknown, Fit::Yes)
            }
            (Ty::Pointer(value), Ty::Pointer(wanted)) => self.csharp_takes(value, wanted, is_receiver).min(Fit::Yes),
            (value, Ty::Pointer(of)) if !is_receiver => self.csharp_takes(value, of, false).min(Fit::Yes),
            (value, Ty::Pointer(_)) => unless(self.is_value_type(value).is_some()),
            (Ty::Pointer(_), wanted) => unless(self.is_value_type(wanted) == Some(true)),
            (Ty::Outside(Origin::Named(one)), Ty::Outside(Origin::Named(other)))
                if is_basic(value) && is_basic(wanted) =>
            {
                let is_number = |ty| matches!(kind(ty), Some((Kind::Number, _)));
                if !is_receiver && is_number(value) && is_number(wanted) {
                    number_fit(*one, *other)
                } else {
                    Fit::No
                }
            }
            // No number holds anything.
            (value, wanted)
                if matches!(kind(value), Some((Kind::Number | Kind::Value, _)))
                    && (matches!(wanted, Ty::Sequence(_)) || self.csharp_is_list(wanted)) =>
            {
                Fit::No
            }
            (value, wanted) if self.csharp_is_list(wanted) => {
                let each = self.csharp_each(value);
                let is_list =
                    kind(value).is_some_and(|(kind, _)| kind != Kind::Text) || matches!(value, Ty::Sequence(_));
                let fit = match wanted {
                    Ty::Applied(of, args) if is_list => (of, self.csharp_takes(&each, &args[0], true)),
                    _ => return self.takes_above(value, wanted, is_receiver),
                };
                match fit {
                    (_, Fit::No) => Fit::No,
                    (of, Fit::Same | Fit::Yes) if self.is_one_type(of, &platform("IEnumerable`1", [])) => Fit::Yes,
                    _ => Fit::Unknown,
                }
            }
            (Ty::Sequence(value), Ty::Sequence(wanted)) => match self.csharp_takes(value, wanted, true) {
                Fit::Yes if self.is_value_type(value) == Some(false) => Fit::Yes,
                fit => fit.min(Fit::Unknown),
            },
            // `Box<Square>` is no `Box<Shape>`, but an interface can say that it takes the one for the other.
            (Ty::Applied(of, given), Ty::Applied(other, asked)) if of.is_same(other) && of.thing().is_some() => {
                let mut each = given.iter().zip(asked.iter());
                let is_open = each.any(|(one, other)| self.csharp_takes(one, other, true) == Fit::Unknown);
                unless(!is_open && matches!(**of, Ty::Named { kind: DeclKind::Class, .. }))
            }
            _ => self.takes_above(value, wanted, is_receiver),
        }
    }

    /// The same by what stands above the type of the value.
    fn takes_above(&self, value: &Ty<'g>, wanted: &Ty<'g>, is_receiver: bool) -> Fit {
        // The project can say how to convert values of its types.
        let is_converted = !is_receiver && [value, wanted].into_iter().any(|ty| self.can_convert(ty));
        let is_receiver = !is_converted;
        if value.clone().unapplied().thing().is_none() {
            // No type of a package extends one of the project. `0` stands for a value of any enum.
            let is_zero = matches!(wanted, Ty::Named { kind: DeclKind::Enum, .. })
                && matches!(kind(value), Some((Kind::Number, _)));
            return if is_receiver && !is_zero && wanted.clone().unapplied().thing().is_some() {
                Fit::No
            } else {
                Fit::Unknown
            };
        }
        let above = self.csharp_above(value);
        let fits = above.iter().map(|base| self.bounded(Fit::Unknown, || self.csharp_takes(base, wanted, true)));
        // Nothing extends a number, a text, an array or a function type.
        let is_last = matches!(kind(wanted), Some((Kind::Number | Kind::Value | Kind::Text, _)))
            || matches!(wanted, Ty::Sequence(_))
            || taken_count(wanted).is_some();
        match fits.max() {
            Some(Fit::Same | Fit::Yes) => Fit::Yes,
            // A type of a package that stands above it can extend any other one there.
            Some(Fit::Unknown) if !is_last => Fit::Unknown,
            _ if is_receiver => Fit::No,
            _ => Fit::Unknown,
        }
    }

    /// Whether a type of the project has an `implicit operator`, or can have one that nobody sees.
    fn can_convert(&self, ty: &Ty<'g>) -> bool {
        let of = ty.clone().unapplied();
        let is_class = !matches!(of, Ty::Named { kind: DeclKind::Enum | DeclKind::Interface | DeclKind::Type, .. });
        is_class
            && of.thing().is_some_and(|(key, symbol)| {
                let name = Name::new(CONVERSION);
                let hits = self.csharp_hits(key, name, Meaning::VALUE);
                !hits.is_empty() || hits.is_open || hits.is_lost || self.can_have_more(key, symbol, name)
            })
    }

    /// Whether a function literal or method group can stand for a type.
    pub(super) fn takes_function(&self, literal: Option<SignatureId>, wanted: &Ty<'g>) -> Fit {
        let most = literal.and_then(|id| self.facts.signatures[id].max_args);
        let wanted = self.csharp_plain(wanted);
        if literal.is_none() && kind(&wanted).is_some_and(|(kind, _)| kind == Kind::Quoted) {
            return Fit::No;
        }
        let of_project = || {
            let (_, symbol) = wanted.clone().unapplied().thing()?;
            let item = self.item_of(symbol?)?;
            let signature = item.signature.filter(|_| item.kind == DeclKind::Type)?;
            Some(item.place.list(item.place.signature(signature).params).count())
        };
        let Some(count) = taken_count(&wanted).or_else(of_project) else {
            let is_known = kind(&wanted).is_some_and(|(kind, _)| !matches!(kind, Kind::Any | Kind::Quoted))
                || self.is_value_type(&wanted) == Some(true)
                || matches!(wanted, Ty::Sequence(_))
                || wanted.unapplied().thing().is_some();
            return if is_known { Fit::No } else { Fit::Unknown };
        };
        if most.is_none_or(|most| most as usize == count) {
            Fit::Unknown
        } else {
            Fit::No
        }
    }

    /// Whether the value is one of a plain type of the platform by its name: `ILogger<Shop>` is an `ILogger`.
    pub(super) fn is_plain_form(&self, value: &Ty<'g>, wanted: &Ty<'g>) -> bool {
        let named = |ty: &Ty| if let Ty::Outside(Origin::Named(name)) = ty { Some(*name) } else { None };
        let (Some(of), Some(plain)) = (named(&value.clone().unapplied()), named(wanted)) else { return false };
        PLAIN.iter().any(|(one, other)| Name::new(one) == of && Name::new(other) == plain)
    }

    /// What a text, a number or a date has under a name, or its type.
    fn of_basic(&self, before: &Ty<'g>, name: Name) -> Option<Ty<'g>> {
        let ty = self.csharp_plain(&before.clone().value());
        let (of @ (Kind::Text | Kind::Number | Kind::Value), _) = kind(&ty)? else { return None };
        match () {
            _ if is_among(name, SAME) => Some(ty),
            _ if is_among(name, COUNTS) => Some(platform("int", [])),
            _ if of == Kind::Text && is(name, &["Split"]) => Some(Ty::Sequence(Rc::new(ty))),
            _ => None,
        }
    }

    fn is_one_type(&self, one: &Ty<'g>, other: &Ty<'g>) -> bool {
        let both = |one: &Ty<'g>, other: &Ty<'g>| self.is_one_type(&self.csharp_plain(one), &self.csharp_plain(other));
        match (one, other) {
            (Ty::Outside(Origin::Named(one)), Ty::Outside(Origin::Named(other))) => one == other,
            (Ty::Outside(_) | Ty::Plain, _) | (_, Ty::Outside(_) | Ty::Plain) => false,
            (Ty::Applied(of, given), Ty::Applied(other, others)) => {
                let is_tuple = |ty: &Ty| matches!(ty, Ty::Sequence(_) | Ty::Inline(_, None));
                let is_one = is_tuple(of) && is_tuple(other) || self.is_one_type(of, other);
                is_one
                    && given.len() == others.len()
                    && given.iter().zip(others.iter()).all(|(one, other)| both(one, other))
            }
            (Ty::Applied(..), _) | (_, Ty::Applied(..)) => false,
            (Ty::Pointer(one), Ty::Pointer(other)) | (Ty::Sequence(one), Ty::Sequence(other)) => both(one, other),
            _ => match (one.thing(), other.thing()) {
                (Some((one, _)), Some((other, _))) => one == other,
                _ => one.is_same(other),
            },
        }
    }

    pub(super) fn csharp_is_list(&self, ty: &Ty<'g>) -> bool {
        matches!(kind(ty), Some((Kind::List | Kind::Lists, [_])))
    }

    /// What a loop over a value gives.
    pub(super) fn csharp_each(&self, ty: &Ty<'g>) -> Ty<'g> {
        self.csharp_part(ty, Part::Each)
    }

    /// What stands at a place in something: in a collection, in a tuple, or among what a function asks for.
    pub(crate) fn csharp_element(&self, at: Written<'g>, of: &Ty<'g>, part: Part) -> Ty<'g> {
        let callee = match at.term() {
            Term::Name(id) => Some(id),
            Term::Applied { base, .. } => match at.at(base).term() {
                Term::Name(id) => Some(id),
                _ => None,
            },
            _ => None,
        };
        let (Part::Nth(place), Some(id), true) = (part, callee, at.is_own()) else { return self.csharp_part(of, part) };
        let NameShape { name, usage, of: before, .. } = at.name(id);
        match usage {
            Usage::Construct(_) => {
                let Some(item) = self.csharp_constructor(&of.clone().value(), usage) else { return Ty::Unknown };
                self.csharp_asked(id, &item, place as usize)
            }
            Usage::Call(_) => match self.meaning(at, id) {
                Resolution::External => self.asked_outside(id, name, before.map(|of| self.eval(at.at(of))), place),
                found => match self.item_behind(found) {
                    Some(item) if item.kind == DeclKind::Function => self.csharp_asked(id, &item, place as usize),
                    Some(_) => self.csharp_part(of, part),
                    None => Ty::Unknown,
                },
            },
            _ => self.csharp_part(of, part),
        }
    }

    /// The constructor that runs for a type if only one can, or the type itself where its head says what it takes.
    pub(super) fn csharp_constructor(&self, ty: &Ty<'g>, usage: Usage) -> Option<Item<'g>> {
        let of = ty.clone().unapplied();
        let (_, symbol) = of.thing()?;
        let item = self.item_of(symbol?)?;
        match self.csharp_member(&of.type_name(), Name::new(CONSTRUCTOR), usage, self.file) {
            Resolution::Target(symbol) if item.signature.is_none() => self.item_of(symbol),
            found if found.is_missing() || found == Resolution::External => {
                Some(item).filter(|item| item.signature.is_some())
            }
            _ => None,
        }
    }

    /// Whether a name from outside is one of the platform that never looks for a name ([`NAMELESS`]).
    pub(super) fn csharp_is_nameless(&self, id: UseId) -> bool {
        let name = self.name_of(id);
        let Use { place, usage, .. } = self.facts.uses[id];
        let is_word = NAMELESS_WORDS.contains(&name);
        let is_type = matches!(usage, Usage::Type | Usage::Construct(_));
        let Place::Member(of) = place else { return is_word };
        let ty = self.csharp_plain(&self.eval(self.own(of)));
        let is_of_lists = || is_word || METHOD_OF.contains_key(&name) || ITEMS_OF_COLLECTIONS.contains(&name);
        match (&ty, kind(&ty)) {
            (Ty::Sequence(_), _) | (_, Some((Kind::List | Kind::Lists | Kind::Map | Kind::Group, _))) => is_of_lists(),
            (_, Some((Kind::Number | Kind::Value | Kind::Text | Kind::Any, _))) => basic_has(&ty, name) == Some(true),
            (_, Some(_)) => true,
            (Ty::TypeName(of), _) if kind(of).is_some() => true,
            // LINQ, unless the type can have the method from a class of a package.
            (Ty::Named { key, .. }, _) if is_word || METHOD_OF.contains_key(&name) => !self.is_run_outside(*key),
            (Ty::Applied(of, _), _) if matches!(**of, Ty::Outside(origin) if is_nameless(origin)) => true,
            // `Array.Empty<Box>()`
            _ => {
                let class = name_in(self.facts, of).filter(|class| !self.resolve(*class).is_found());
                is_word && is_type || class.is_some_and(|class| NAMELESS_WORDS.contains(&self.name_of(class)))
            }
        }
    }

    /// Whether a value of the project can stand behind a type that does not name one: `object`, an interface from a package.
    pub(super) fn csharp_hides(&self, ty: &Ty<'g>) -> bool {
        let ty = self.csharp_plain(ty);
        let is_basic = matches!(kind(&ty), Some((Kind::Number | Kind::Value | Kind::Text, _)));
        matches!(ty, Ty::Unknown) || !ty.touches_project() && !is_basic
    }

    fn csharp_part(&self, of: &Ty<'g>, part: Part) -> Ty<'g> {
        let ty = self.csharp_plain(&of.clone().value());
        if let Some((kind, given)) = kind(&ty) {
            let at = |index: usize| given.get(index).cloned().unwrap_or(Ty::Unknown);
            return match (kind, part) {
                (Kind::Text, _) => platform("char", []),
                (Kind::List | Kind::Lists | Kind::Holder, Part::Each | Part::Value) => at(0),
                (Kind::Map, Part::Each) => platform("KeyValuePair`2", given.iter().cloned()),
                (Kind::Map, Part::Value) | (Kind::Group, Part::Each) => at(1),
                (Kind::Pair, Part::Nth(index)) => at(index as usize),
                (Kind::Function, Part::Nth(index)) if index as usize + 1 < given.len() => at(index as usize),
                (Kind::Action | Kind::Test, Part::Nth(index)) => at(index as usize),
                (Kind::Comparison, Part::Nth(_)) | (Kind::Handler, Part::Nth(1)) => at(0),
                (Kind::Handler, Part::Nth(_)) => platform("object", []),
                (Kind::Quoted, _) => self.csharp_part(&at(0), part),
                _ => lost_in(&ty),
            };
        }
        match &ty {
            Ty::Sequence(each) if !matches!(part, Part::Nth(_)) => each.as_ref().clone(),
            Ty::Applied(of, given) if matches!(**of, Ty::Sequence(_) | Ty::Inline(_, None)) => match part {
                Part::Nth(index) => given.get(index as usize).cloned().unwrap_or(Ty::Unknown),
                _ => Ty::Unknown,
            },
            _ => match (ty.clone().unapplied().thing(), part) {
                (None, _) => lost_in(&ty),
                (Some((_, Some(symbol))), Part::Nth(index)) => self.taken_by(&ty, symbol, index as usize),
                (Some((key, _)), Part::Value) => match self.csharp_inside(key, Name::new(INDEXER), Meaning::VALUE) {
                    Resolution::Target(symbol) => self.of_member(&ty, symbol),
                    _ => self.part_above(&ty, part),
                },
                _ => self.part_above(&ty, part),
            },
        }
    }

    /// A type of the project holds what the collection holds that it extends.
    fn part_above(&self, ty: &Ty<'g>, part: Part) -> Ty<'g> {
        let above = self.csharp_above(ty);
        let known = above.iter().find(|base| matches!(kind(base), Some((Kind::List | Kind::Lists | Kind::Map, _))));
        known
            .or(above.iter().find(|base| base.touches_project()))
            .map_or(Ty::Unknown, |base| self.bounded(Ty::Unknown, || self.csharp_part(base, part)))
    }

    /// What a function type of the project takes at a place, or what a record gives there when code takes it apart.
    fn taken_by(&self, ty: &Ty<'g>, symbol: Symbol, index: usize) -> Ty<'g> {
        let Some((item, id)) = self.item_of(symbol).and_then(|item| Some((item, item.signature?))) else {
            return Ty::Unknown;
        };
        // A type can say itself what it gives.
        let of = ty.clone().unapplied().thing();
        let is_own = |(key, _)| !self.csharp_hits(key, Name::new("Deconstruct"), Meaning::VALUE).is_empty();
        if item.kind != DeclKind::Type && of.is_some_and(is_own) {
            return Ty::Unknown;
        }
        let written = item.place.list(item.place.signature(id).params).nth(index);
        written.map_or(Ty::Unknown, |written| self.for_owner(ty, &item, self.eval_value(written)))
    }

    /// The type of a member of a type, for what that one was given.
    fn of_member(&self, ty: &Ty<'g>, symbol: Symbol) -> Ty<'g> {
        let Some(item) = self.item_of(symbol) else { return Ty::Unknown };
        let given: Vec<_> = self.arguments(ty, &item).into_iter().collect();
        self.type_of_item(item).with_each(&given)
    }

    /// A type that the declaration of another one writes, for what that one was given.
    fn for_owner(&self, owner: &Ty<'g>, item: &Item<'g>, ty: Ty<'g>) -> Ty<'g> {
        match owner {
            Ty::Applied(_, given) => ty.with_each(&[(item.first_type_parameter(), given.clone())]),
            _ => ty,
        }
    }

    /// Whether a value of the type can be called like a function.
    pub(super) fn csharp_can_run(&self, ty: &Ty<'g>) -> bool {
        let ty = self.csharp_plain(ty);
        match (kind(&ty), ty.clone().unapplied().thing()) {
            (Some((kind, _)), _) => {
                matches!(kind, Kind::Function | Kind::Action | Kind::Test | Kind::Comparison | Kind::Handler)
            }
            (_, Some((_, symbol))) => {
                symbol.and_then(|symbol| self.item_of(symbol)).is_some_and(|item| item.kind == DeclKind::Type)
            }
            _ => !matches!(ty, Ty::Sequence(_) | Ty::Applied(..) | Ty::Pointer(_)),
        }
    }

    /// What a call of a value gives.
    fn given_by(&self, ty: &Ty<'g>) -> Ty<'g> {
        let ty = self.csharp_plain(ty);
        match (kind(&ty), ty.clone().unapplied().thing()) {
            (Some((Kind::Function, given)), _) => given.last().cloned().unwrap_or(Ty::Unknown),
            (Some((Kind::Test, _)), _) => platform("bool", []),
            (Some((Kind::Comparison, _)), _) => platform("int", []),
            (Some((Kind::Action | Kind::Handler, _)), _) => Ty::Plain,
            (None, Some((_, Some(symbol)))) => {
                match self.item_of(symbol).and_then(|item| Some((item, item.signature?))) {
                    Some((item, id)) if item.kind == DeclKind::Type => {
                        self.for_owner(&ty, &item, self.results(item.place, id))
                    }
                    _ => Ty::Unknown,
                }
            }
            _ => lost_in(&ty),
        }
    }

    /// What a call gives back.
    pub(crate) fn csharp_called(&self, at: Written<'g>, callee: TermId, args: List) -> Ty<'g> {
        // A query over anything but a collection can run a `Select` of the project, which gives whatever it likes.
        if let Term::BuiltIn(_) = at.at(callee).term() {
            let mut each = at.list(args).map(|value| self.eval_value(value));
            let is_known = |of: &Ty<'g>| self.csharp_is_list(of) || !matches!(self.csharp_each(of), Ty::Unknown);
            return each.next().filter(is_known).and(each.next()).unwrap_or(Ty::Unknown);
        }
        let (of, types) = match at.at(callee).term() {
            Term::Applied { base, args } => (base, at.list(args).map(|ty| self.eval_value(ty)).collect()),
            _ => (callee, Vec::new()),
        };
        let (Term::Name(id), true) = (at.at(of).term(), at.is_own()) else {
            return self.given_by(&self.eval_value(at.at(callee)));
        };
        let NameShape { name, of: before, .. } = at.name(id);
        let found = self.meaning(at, id);
        let result = |item: Item<'g>| match item.kind {
            DeclKind::Function => self.csharp_result(id, &item),
            _ => self.given_by(&self.eval_value(at.at(of))),
        };
        match found {
            Resolution::External => {
                let before = before.map(|of| self.eval(at.at(of)));
                self.given_outside(name, before, &types, &at.list(args).collect::<Vec<_>>())
            }
            // Nobody knows which one runs, but all of them can give the same.
            Resolution::OneOf(set)
                if self.sets.borrow()[set as usize].rest == Some(Resolution::Ambiguous(Reason::SeveralMembers)) =>
            {
                let targets = self.sets.borrow()[set as usize].targets.clone();
                let mut each = targets
                    .iter()
                    .map(|target| self.item_behind(Resolution::from(*target)).map_or(Ty::Unknown, &result));
                let first = each.next().unwrap_or(Ty::Unknown);
                if each.all(|other| self.is_one_type(&first, &other)) {
                    first
                } else {
                    Ty::Unknown
                }
            }
            Resolution::Several(_) => {
                self.first_target(found).and_then(|symbol| self.item_of(symbol)).map_or(Ty::Unknown, result)
            }
            found => self.item_behind(found).map_or(Ty::Unknown, result),
        }
    }

    /// What a method of a package gives back.
    fn given_outside(&self, name: Name, before: Option<Ty<'g>>, types: &[Ty<'g>], args: &[Written<'g>]) -> Ty<'g> {
        let value =
            before.as_ref().filter(|before| !matches!(before, Ty::TypeName(_))).map(|value| self.csharp_plain(value));
        match value.as_ref() {
            Some(_) if is(name, &["ToString"]) => return platform("string", []),
            Some(_) if is(name, &["GetHashCode"]) => return platform("int", []),
            Some(_) if is(name, &["Equals"]) => return platform("bool", []),
            Some(Ty::Pointer(of)) if is(name, &["GetValueOrDefault"]) => return of.as_ref().clone(),
            Some(value) if is(name, &["ConfigureAwait"]) => return value.clone(),
            _ => {}
        }
        if let Some(ty) = before.as_ref().and_then(|before| self.of_basic(before, name)) {
            return ty;
        }
        if let Some(Ty::TypeName(ty)) = &before {
            let is_of = |word: &str| matches!(**ty, Ty::Outside(Origin::Named(of)) if of == Name::new(word));
            let maker = MAKERS.iter().find(|(of, method, _)| is(name, &[method]) && is_of(of));
            match (maker, types) {
                (Some((.., Gives::One)), [only]) => return only.clone(),
                (Some((.., Gives::Array)), [only]) => return Ty::Sequence(Rc::new(only.clone())),
                (Some(_), [only]) => return platform("IEnumerable`1", [only.clone()]),
                _ => {}
            }
            if is_of("Enum") && is(name, &["GetName"]) {
                return platform("string", []);
            }
        }
        if let (true, [only]) = (is(name, &["Cast", "OfType"]), types) {
            return platform("IEnumerable`1", [only.clone()]);
        }
        if let (true, [only]) = (is(name, &["GetRequiredService", "GetService"]), types) {
            return only.clone();
        }
        if let (true, [only], None) = (is(name, &["FromResult"]), args, &value) {
            return platform("Task`1", [self.eval_value(*only)]);
        }
        let each = value.as_ref().map(|value| self.csharp_each(value)).filter(|each| !matches!(each, Ty::Unknown));
        if let Some((each, (gives, is_async))) = each.zip(METHOD_OF.get(&name)) {
            let many = |ty: Ty<'g>| platform("IEnumerable`1", [ty]);
            // What a function that it takes makes of each value.
            let made_by = |at: usize| match args.get(at).map(|arg| self.eval_value(*arg)) {
                Some(Ty::Function(place, id, _)) => self.results(place, id),
                _ => Ty::Unknown,
            };
            let made = || made_by(0);
            let ty = match gives {
                Gives::All => many(each),
                Gives::One => each,
                Gives::Truth => platform("bool", []),
                Gives::Count => platform("int", []),
                Gives::Results if args.len() == 1 => many(made()),
                Gives::Inner if args.len() == 1 => many(self.csharp_each(&made())),
                Gives::Groups if args.len() == 1 => many(platform("IGrouping`2", [made(), each])),
                Gives::Map if args.len() == 1 => platform("Dictionary`2", [made(), each]),
                Gives::Map => platform("Dictionary`2", [made(), made_by(1)]),
                _ => Ty::Unknown,
            };
            return if *is_async { platform("Task`1", [ty]) } else { ty };
        }
        let is_told =
            |arg: &Written<'g>| matches!(arg.term(), Term::Function(_)) || self.eval_value(*arg).touches_project();
        let is_told = before.iter().chain(types).any(Ty::touches_project) || args.iter().any(is_told);
        if is_told {
            Ty::Unknown
        } else {
            Ty::Outside(Origin::Closed)
        }
    }

    /// What a method of a package asks for at a place: a function that gets each value of a sequence, or such a value.
    fn asked_outside(&self, id: UseId, name: Name, before: Option<Ty<'g>>, place: u32) -> Ty<'g> {
        let Some(before) = before else { return Ty::Unknown };
        let value = Some(self.csharp_plain(&before)).filter(|value| !matches!(value, Ty::TypeName(_)));
        if let (Ty::TypeName(ty), true) = (&before, place > 0 && is(name, &["TryParse"])) {
            // `Enum.TryParse<Color>(text, out var color)`, `int.TryParse(text, out var size)`
            let types = self.given_types(id);
            return types.first().cloned().unwrap_or_else(|| ty.as_ref().clone());
        }
        if let Some(value) = &value {
            let each = self.csharp_each(value);
            let is_known = !matches!(each, Ty::Unknown);
            if is_known && is(name, &["Aggregate"]) {
                // It hands on what it has so far, which starts with the first value or with another one in front.
                let start = if place == 0 { None } else { self.csharp_argument(id, 0) };
                return platform("Action`2", [start.unwrap_or_else(|| each.clone()), each]);
            }
            if let (true, 1, Some(other)) = (is_known && is(name, &["Zip"]), place, self.csharp_argument(id, 0)) {
                return platform("Action`2", [each, self.csharp_each(&other)]);
            }
            if is_known && METHOD_OF.contains_key(&name) {
                let is_one = is(name, &["Append", "Contains", "IndexOf", "Prepend", "Remove"]);
                return if is_one { each } else { platform("Action`2", [each, platform("int", [])]) };
            }
            match (kind(value), place) {
                (Some((Kind::Map, [_, held])), 1) if is(name, &["Add", "TryAdd", "TryGetValue", "TryRemove"]) => {
                    return held.clone();
                }
                (Some((Kind::List | Kind::Lists, [held])), 0)
                    if is(
                        name,
                        &["Add", "AddAsync", "Enqueue", "Push", "TryDequeue", "TryPeek", "TryPop", "TryTake"],
                    ) =>
                {
                    return held.clone();
                }
                (Some((Kind::List | Kind::Lists, [held])), 1) if is(name, &["Insert"]) => return held.clone(),
                (Some((Kind::List, [held])), 0) if is(name, &["Sort"]) => {
                    return platform("Comparison`1", [held.clone()]);
                }
                _ => {}
            }
        }
        // Another argument can say what this one gets.
        if before.touches_project() || self.has_told_others(id, place as usize) {
            Ty::Unknown
        } else {
            Ty::Outside(Origin::Closed)
        }
    }

    /// What is known about a name that belongs to a package. A type hands on what it is given: `List<Box>`.
    pub(crate) fn csharp_outside(
        &self,
        at: Written<'g>,
        id: UseId,
        before: Option<&Ty<'g>>,
        given: &[Ty<'g>],
    ) -> Ty<'g> {
        let NameShape { name, usage, .. } = at.name(id);
        let known = WORD_OF.get(&name).copied().unwrap_or(name);
        let ty = Ty::Outside(Origin::Named(known));
        let is_type = matches!(usage, Usage::Type | Usage::Qualifier | Usage::Construct(_));
        if is_type && !given.is_empty() {
            return Ty::Applied(Rc::new(ty), given.into()).type_name();
        }
        let Some(before) = before.filter(|_| !is_type) else {
            // One that a type around has from a package can be a value of any type. Otherwise a type has the name.
            return match usage {
                Usage::Call(_) => Ty::Outside(Origin::Closed),
                _ if is_type || !self.can_inherit(id) => ty.type_name(),
                _ => Ty::Unknown,
            };
        };
        if matches!(usage, Usage::Call(_)) {
            // The method itself. Calls ask for what it takes and gives.
            return Ty::Outside(Origin::Closed);
        }
        if let Some(ty) = self.of_basic(before, name) {
            return ty;
        }
        let value = self.csharp_plain(before);
        let item = |at: usize| Name::new(&format!("Item{}", at + 1)) == name;
        match (&value, kind(&value)) {
            (Ty::Pointer(of), _) if is(name, &["Value"]) => of.as_ref().clone(),
            (Ty::Applied(of, given), None) if matches!(**of, Ty::Sequence(_) | Ty::Inline(_, None)) => {
                (0..given.len()).find(|at| item(*at)).map_or(Ty::Unknown, |at| given[at].clone())
            }
            (_, Some((Kind::Holder, [held]))) if is(name, &["Result", "Value"]) => held.clone(),
            (_, Some((Kind::Pair, [_, held]))) if is(name, &["Value"]) => held.clone(),
            (_, Some((Kind::Pair | Kind::Group, [key, _]))) if is(name, &["Key"]) => key.clone(),
            (_, Some((Kind::Map, [key, _]))) if is(name, &["Keys"]) => platform("IEnumerable`1", [key.clone()]),
            (_, Some((Kind::Map, [_, held]))) if is(name, &["Values"]) => platform("IEnumerable`1", [held.clone()]),
            (_, Some(_)) if is(name, &["Count", "Length"]) => platform("int", []),
            (Ty::Sequence(_), _) if is(name, &["Length"]) => platform("int", []),
            _ => lost_in(&value.value()),
        }
    }
}
