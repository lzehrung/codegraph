//! What C# knows about .NET: which of its types hold values of others, which members they have, and what those give. What a
//! type that is not listed was given is lost behind it, and so is what a call there got from the project.

use crate::engine::facts::flags::csharp as marks;
use std::sync::{Arc, LazyLock};

use super::collections::{lost_in, platform, Collections, Gives, Kind};
use super::csharp::Csharp;
use super::overloads::{Fit, Overloads};
use super::*;
use crate::engine::facts::csharp::{CONVERSION, INDEXER};
use crate::engine::facts::{name_in, DeclKind, List, Part, SignatureId};
use crate::engine::name::HashedSet;
use crate::engine::tables::Item;

/// Types with the number of types that they are given, and all members that one of them has besides those of every value.
/// A function of the project never runs in place of these, and an interface of this list asks for nothing else.
const TYPES: [(Kind, &str, &str); 19] = [
    (Kind::Any, "object", ""),
    (
        Kind::Number,
        "byte char decimal double float int long nint nuint sbyte short uint ulong ushort",
        "CompareTo GetTypeCode Scale ToInt32 ToInt64 ToPointer ToUInt32 ToUInt64 TryFormat",
    ),
    (Kind::Value, "DateOnly DateTime DateTimeOffset Guid TimeOnly TimeSpan bool", OF_DATES),
    (Kind::Text, "string", OF_TEXTS),
    (
        Kind::List,
        "BlockingCollection`1 Collection`1 ConcurrentBag`1 ConcurrentQueue`1 ConcurrentStack`1 DbSet`1 FrozenSet`1 \
        HashSet`1 ImmutableArray`1 ImmutableHashSet`1 ImmutableList`1 LinkedList`1 List`1 ObservableCollection`1 \
        Queue`1 ReadOnlyCollection`1 ReadOnlySpan`1 SortedSet`1 Span`1 Stack`1",
        OF_COLLECTIONS,
    ),
    (
        Kind::Lists,
        "IAsyncEnumerable`1 ICollection`1 IEnumerable`1 IList`1 IOrderedEnumerable`1 IOrderedQueryable`1 IQueryable`1 \
        IReadOnlyCollection`1 IReadOnlyList`1 IReadOnlySet`1 ISet`1",
        OF_COLLECTIONS,
    ),
    (
        Kind::Map,
        "ConcurrentDictionary`2 Dictionary`2 FrozenDictionary`2 IDictionary`2 IReadOnlyDictionary`2 \
        ImmutableDictionary`2 ReadOnlyDictionary`2 SortedDictionary`2 SortedList`2",
        OF_COLLECTIONS,
    ),
    (Kind::Pair, "KeyValuePair`2", "Deconstruct Key Value"),
    (Kind::Group, "IGrouping`2", "GetEnumerator Key"),
    (Kind::Holder, "Lazy`1 Nullable`1 Task`1 ValueTask`1", OF_TASKS),
    (Kind::Function, "Converter`2 Func`1 Func`2 Func`3 Func`4 Func`5 Func`6", OF_FUNCTIONS),
    (Kind::Action, "Action Action`1 Action`2 Action`3 Action`4 Action`5", OF_FUNCTIONS),
    (Kind::Test, "Predicate`1", OF_FUNCTIONS),
    (Kind::Comparison, "Comparison`1", OF_FUNCTIONS),
    (Kind::Handler, "EventHandler`1", OF_FUNCTIONS),
    (Kind::Quoted, "Expression`1", "Body Compile Name NodeType Parameters Reduce ReturnType TailCall Type Update"),
    (Kind::Contract, "ICollection IDictionary IEnumerable IList", OF_COLLECTIONS),
    (
        Kind::Contract,
        "IAsyncDisposable ICloneable IComparable IComparable`1 IComparer IComparer`1 ICustomFormatter IDisposable \
        IEnumerator IEnumerator`1 IEqualityComparer IEqualityComparer`1 IEquatable`1 IFormatProvider IFormattable \
        INotifyPropertyChanged IObservable`1 IObserver`1 IProgress`1 IServiceProvider ISpanFormattable",
        "Clone Compare CompareTo Current Dispose DisposeAsync Format GetFormat GetService MoveNext OnCompleted OnError \
        OnNext PropertyChanged Report Reset Subscribe TryFormat",
    ),
    (
        Kind::Base,
        "ApplicationException ArgumentException ArgumentNullException ArgumentOutOfRangeException Attribute Comparer`1 \
        EqualityComparer`1 EventArgs Exception FormatException IOException InvalidOperationException \
        NotSupportedException SystemException",
        "ActualValue Compare Data GetBaseException GetObjectData HResult HelpLink InnerException IsDefaultAttribute \
        Match Message ParamName Source StackTrace TargetSite TypeId",
    ),
];

const OF_DATES: &str =
    "Add AddDays AddHours AddMicroseconds AddMilliseconds AddMinutes AddMonths AddSeconds AddTicks AddYears CompareTo \
    Date DateTime Day DayNumber DayOfWeek DayOfYear Days Deconstruct Divide Duration EqualsExact GetDateTimeFormats \
    GetTypeCode Hour Hours IsBetween IsDaylightSavingTime Kind LocalDateTime Microsecond Microseconds Millisecond \
    Milliseconds Minute Minutes Month Multiply Nanosecond Nanoseconds Negate Offset Second Seconds Subtract Ticks \
    TimeOfDay ToBinary ToByteArray ToDateTime ToFileTime ToFileTimeUtc ToLocalTime ToLongDateString ToLongTimeString \
    ToOADate ToOffset ToShortDateString ToShortTimeString ToTimeSpan ToUniversalTime ToUnixTimeMilliseconds \
    ToUnixTimeSeconds TotalDays TotalHours TotalMicroseconds TotalMilliseconds TotalMinutes TotalNanoseconds \
    TotalOffsetMinutes TotalSeconds TryFormat TryWriteBytes UtcDateTime UtcTicks Variant Version Year";

const OF_TEXTS: &str =
    "Clone CompareTo Contains CopyTo EndsWith EnumerateRunes GetEnumerator GetPinnableReference GetTypeCode IndexOf \
    IndexOfAny Insert IsNormalized LastIndexOf LastIndexOfAny Length Normalize PadLeft PadRight Remove Replace \
    ReplaceLineEndings Split StartsWith Substring ToCharArray ToLower ToLowerInvariant ToUpper ToUpperInvariant Trim \
    TrimEnd TrimStart TryCopyTo";

const OF_COLLECTIONS: &str =
    "Add AddAfter AddAsync AddBefore AddFirst AddLast AddOrUpdate AddRange As AsMemory AsQueryable AsReadOnly AsSpan \
    Attach BinarySearch BoundedCapacity Capacity CastArray Clear Clone CollectionChanged Comparer CompleteAdding \
    Contains ContainsKey ContainsValue ConvertAll CopyTo Count CreateOrderedEnumerable Dequeue Dispose ElementType \
    Enqueue EnsureCapacity Entry Except ExceptWith Exists Expression Fill Find FindAll FindAsync FindIndex FindLast \
    FindLastIndex First ForEach GetAlternateLookup GetAsyncEnumerator GetConsumingEnumerable GetEnumerator \
    GetKeyAtIndex GetLength GetLongLength GetLowerBound GetObjectData GetOrAdd GetPinnableReference GetRange \
    GetUpperBound GetValue GetValueAtIndex GetValueRefOrNullRef GetViewBetween IndexOf IndexOfKey IndexOfValue \
    Initialize Insert InsertRange Intersect IntersectWith IsAddingCompleted IsCompleted IsDefault IsDefaultOrEmpty \
    IsEmpty IsFixedSize IsProperSubsetOf IsProperSupersetOf IsReadOnly IsSubsetOf IsSupersetOf IsSynchronized ItemRef \
    Items KeyComparer Keys Last LastIndexOf Length Local LongLength Max Min Move OfType OnDeserialization Overlaps \
    Peek Pop Provider Push PushRange Rank Remove RemoveAll RemoveAt RemoveFirst RemoveLast RemoveRange RemoveWhere \
    Replace Reverse SetEquals SetItem SetItems SetValue SetValueAtIndex Slice Sort SymmetricExcept \
    SymmetricExceptWith SyncRoot Take ToArray ToBuilder TrimExcess TrueForAll TryAdd TryCopyTo TryDequeue \
    TryGetAlternateLookup TryGetKey TryGetValue TryPeek TryPop TryPopRange TryRemove TryTake TryUpdate Union \
    UnionWith Update UpdateRange ValueComparer Values WithComparer WithComparers";

const OF_TASKS: &str =
    "AsTask AsyncState ConfigureAwait ContinueWith CreationOptions Dispose Exception GetAwaiter GetValueOrDefault \
    HasValue Id IsCanceled IsCompleted IsCompletedSuccessfully IsFaulted IsValueCreated Preserve Result \
    RunSynchronously Start Status Value Wait WaitAsync";

const OF_FUNCTIONS: &str =
    "BeginInvoke Clone DynamicInvoke EndInvoke GetInvocationList GetObjectData HasSingleTarget Invoke Method Target";

/// The other names of the types that are words of the language.
const WORDS: [(&str, &str); 7] = [
    ("Boolean", "bool"),
    ("Double", "double"),
    ("Int32", "int"),
    ("Int64", "long"),
    ("Object", "object"),
    ("Single", "float"),
    ("String", "string"),
];

type Results = HashedMap<Name, (Gives, bool)>;

/// What a member gives, by its name. Each name can end in `Async`, and is then a promise of the same.
fn results(table: &[(Gives, &str)]) -> Results {
    let each = table.iter().flat_map(|(gives, names)| names.split(' ').map(move |name| (*gives, name)));
    each.flat_map(|(gives, name)| {
        [(Name::new(name), (gives, false)), (Name::new(&format!("{name}Async")), (gives, true))]
    })
    .collect()
}

/// For a sequence of values.
static OF_SEQUENCES: LazyLock<Results> = LazyLock::new(|| {
    results(&[
        (Gives::All, "Append AsEnumerable AsNoTracking AsQueryable Concat DefaultIfEmpty Distinct DistinctBy Except FindAll \
            Include Intersect OrderBy OrderByDescending Prepend Reverse Skip SkipLast SkipWhile Take TakeLast TakeWhile \
            ThenBy ThenByDescending ToArray ToFrozenSet ToHashSet ToImmutableArray ToImmutableList ToList Union Where"),
        (Gives::One, "Dequeue ElementAt ElementAtOrDefault Find FindLast First FirstOrDefault Last LastOrDefault MaxBy \
            MinBy Peek Pop Single SingleOrDefault"),
        (Gives::Truth, "All Any Contains Exists Remove TrueForAll"),
        (Gives::Count, "Count FindIndex IndexOf RemoveAll"),
        (Gives::Results, "ConvertAll Select"),
        (Gives::Inner, "SelectMany"),
        (Gives::Groups, "GroupBy"),
        (Gives::Other, "Average ForEach LongCount Max Min Sum ToLookup"),
        (Gives::Map, "ToDictionary ToFrozenDictionary ToImmutableDictionary"),
    ])
});

/// For a text, a number or a date, or for its type: another one, how many, or an array of them.
static OF_BASICS: LazyLock<Results> = LazyLock::new(|| {
    results(&[
        (
            Gives::One,
            "Add AddDays AddHours AddMilliseconds AddMinutes AddMonths AddSeconds AddYears Concat Empty Format \
            Insert Join MaxValue MinValue NewGuid Now PadLeft PadRight Parse Remove Replace Substring ToLower \
            ToLowerInvariant ToUpper ToUpperInvariant Today Trim TrimEnd TrimStart UtcNow Zero",
        ),
        (Gives::Count, "CompareTo Day DayOfYear Hour IndexOf LastIndexOf Length Millisecond Minute Month Second Year"),
        (Gives::Array, "Split"),
    ])
});

/// For the one type that a call names: `Deserialize<Box>(text)`, `boxes.OfType<Lid>()`.
static OF_NAMED_TYPES: LazyLock<Results> = LazyLock::new(|| {
    results(&[
        (
            Gives::One,
            "CreateInstance Deserialize DeserializeObject GetFromJson GetRequiredService GetService Parse \
            QueryFirst QueryFirstOrDefault QuerySingle QuerySingleOrDefault ReadFromJson",
        ),
        (Gives::All, "Cast Empty GetValues OfType Query"),
    ])
});

static KNOWN: LazyLock<HashedMap<Name, (Kind, Arc<HashedSet<Name>>)>> = LazyLock::new(|| {
    let each = TYPES.iter().flat_map(|(kind, types, members)| {
        let members = members.split_whitespace().map(Name::new).chain(OF_OBJECT.iter().copied());
        let known = (*kind, Arc::new(members.collect()));
        types.split(' ').map(move |name| (Name::new(name), known.clone()))
    });
    each.collect()
});
static WORD_OF: LazyLock<HashedMap<Name, Name>> =
    LazyLock::new(|| WORDS.map(|(name, word)| (Name::new(name), Name::new(word))).into_iter().collect());
/// The methods that every value has.
pub(super) static OF_OBJECT: LazyLock<HashedSet<Name>> = LazyLock::new(|| {
    ["Equals", "GetHashCode", "GetType", "MemberwiseClone", "ToString"].map(Name::new).into_iter().collect()
});

fn is(name: Name, words: &[&str]) -> bool {
    words.iter().any(|word| Name::new(word) == name)
}

/// What is known about a type, and the types that it was given.
fn kind<'t, 'g>(ty: &'t Ty<'g>) -> Option<(Kind, &'t [Ty<'g>])> {
    let (of, given) = if let Ty::Applied(of, given) = ty { (of.as_ref(), &given[..]) } else { (ty, &[][..]) };
    let Ty::Outside(Origin::Named(name)) = of else { return None };
    Some((KNOWN.get(name)?.0, given))
}

/// Whether LINQ has a method of this name.
pub(super) fn is_of_every_sequence(name: Name) -> bool {
    OF_SEQUENCES.contains_key(&name)
}

/// What stands against an argument that would have to become something else for its parameter. See
/// [`Resolver::unlikeliness`].
pub(super) const UNLIKELY: usize = 64;

/// Whether a function of the project certainly is no member that a type of .NET has itself. `is_exact` says that it takes
/// exactly this type: nobody writes one that a method of the type hides, but a text or a number has more in newer versions.
pub(super) fn is_free(ty: &Ty, name: Name, is_exact: bool) -> bool {
    let is_basic = matches!(kind(ty), Some((Kind::Text | Kind::Number | Kind::Value, _)));
    has_itself(ty, name).map_or(is_exact, |has| !has || is_exact && !is_basic)
}

/// Whether a type of .NET has a member of this name itself. Nothing for one that is not listed.
pub(super) fn has_itself(ty: &Ty, name: Name) -> Option<bool> {
    let of = match if let Ty::Applied(of, _) = ty { of.as_ref() } else { ty } {
        Ty::Sequence(_) => Name::new("List`1"),
        Ty::Outside(Origin::Named(of)) => *of,
        _ => return None,
    };
    KNOWN.get(&of).map(|(_, members)| members.contains(&name))
}

/// Whether an interface from outside can ask for a member of the name. One that is not listed can ask for any.
pub(super) fn can_ask(interface: Option<Name>, name: Name) -> bool {
    let known = interface.and_then(|interface| KNOWN.get(&interface));
    known.is_none_or(|(_, members)| members.contains(&name))
}

/// Whether nothing looks for the members of the classes below this one by their names.
pub(super) fn is_harmless(origin: Origin) -> bool {
    matches!(kind(&Ty::Outside(origin)), Some((Kind::Any | Kind::Base, _)))
}

/// What a function type of .NET gives back, and what it takes.
pub(super) fn function_type<'t, 'g>(ty: &'t Ty<'g>) -> Option<(&'t Ty<'g>, &'t [Ty<'g>])> {
    match kind(ty)? {
        (Kind::Function, given) => given.split_last(),
        (Kind::Quoted, [of]) => function_type(of),
        _ => None,
    }
}

impl<'g> Collections<'g> for Csharp<'_, 'g> {
    const SEQUENCE: &'static str = "IEnumerable`1";
    const GROUP: &'static str = "IGrouping`2";
    const MAP: &'static str = "Dictionary`2";
    const COUNT: &'static str = "int";
    const TRUTH: &'static str = "bool";
    const PAIR: &'static str = "KeyValuePair`2";
    const ACTION: &'static str = "Action`2";
    const OBJECT: &'static str = "object";

    fn kind<'t>(&self, ty: &'t Ty<'g>) -> Option<(Kind, &'t [Ty<'g>])> {
        kind(ty)
    }

    fn part(&self, of: &Ty<'g>, part: Part) -> Ty<'g> {
        let ty = self.csharp_plain(&of.clone().value());
        if let Some((kind, given)) = kind(&ty) {
            return match (kind, given) {
                (Kind::Text, _) => platform("char", []),
                (Kind::Quoted, [of]) => self.part(of, part),
                _ => self.held(kind, given, part).unwrap_or_else(|| lost_in(&ty)),
            };
        }
        match &ty {
            Ty::Sequence(each) if !matches!(part, Part::Nth(_)) => each.as_ref().clone(),
            Ty::Applied(of, given) if is_tuple(of) => match part {
                Part::Nth(index) => given.get(index as usize).cloned().unwrap_or(Ty::Unknown),
                _ => Ty::Unknown,
            },
            _ => match (ty.clone().unapplied().thing(), part) {
                (None, _) => lost_in(&ty),
                (Some((_, Some(symbol))), Part::Nth(index)) => self.taken_by(&ty, symbol, index as usize),
                (Some((key, _)), Part::Value) => {
                    let (name, usage) = (Name::new(INDEXER), Usage::Read);
                    let ask = Ask { file: self.file, id: None, name, usage, scope: None };
                    match self.csharp_inside(&ask, key, Meaning::VALUE) {
                        Said::Here(Resolution::Target(symbol)) => self.of_member(&ty, symbol),
                        _ => self.part_above(&ty, part),
                    }
                }
                _ => self.part_above(&ty, part),
            },
        }
    }
}

/// Whether something with types behind it is a tuple, with names for its elements or without.
fn is_tuple(of: &Ty) -> bool {
    matches!(of, Ty::Sequence(_) | Ty::Inline(_, None))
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
                Some(marks::value_type(self.item_of(*symbol)?.flags))
            }
            Ty::Inline(_, None) | Ty::Sequence(_) | Ty::Function(..) => Some(false),
            Ty::Applied(of, _) if is_tuple(of) => Some(true),
            Ty::Applied(of, _) => self.is_value_type(of),
            Ty::Outside(_) => Some(matches!(kind(ty)?.0, Kind::Number | Kind::Value | Kind::Pair)),
            _ => None,
        }
    }

    /// Whether both are certainly one type.
    fn is_same_type(&self, one: &Ty<'g>, other: &Ty<'g>) -> bool {
        match (one, other) {
            (Ty::Outside(Origin::Named(one)), Ty::Outside(Origin::Named(other))) => one == other,
            (Ty::Outside(_) | Ty::Plain, _) => false,
            (Ty::Applied(of, given), Ty::Applied(other, others)) => {
                let mut each = given.iter().zip(others.iter());
                self.is_same_type(of, other)
                    && given.len() == others.len()
                    && each.all(|(one, other)| self.is_same_type(&self.csharp_plain(one), &self.csharp_plain(other)))
            }
            _ => match (one.thing(), other.thing()) {
                (Some((one, _)), Some((other, _))) => one == other,
                _ => one.is_same(other),
            },
        }
    }

    /// Whether a value of a type can stand where another one is asked for. What stands before a dot is not converted.
    pub(super) fn csharp_takes(&self, value: &Ty<'g>, wanted: &Ty<'g>, is_receiver: bool) -> Fit {
        let (value, wanted) = (&self.csharp_plain(value), &self.csharp_plain(wanted));
        let own = self.takes_itself(value, wanted, is_receiver);
        own.unwrap_or_else(|| self.takes_above(value, wanted, is_receiver))
    }

    /// The same by the two types alone. Nothing if what stands above the type of the value decides.
    fn takes_itself(&self, value: &Ty<'g>, wanted: &Ty<'g>, is_receiver: bool) -> Option<Fit> {
        if self.is_same_type(value, wanted) {
            return Some(Fit::Same);
        }
        let only_if = |is_so: bool| if is_so { Fit::Yes } else { Fit::No };
        let is = |ty: &Ty<'g>, kinds: &[Kind]| kind(ty).is_some_and(|(kind, _)| kinds.contains(&kind));
        let is_basic = |ty: &Ty<'g>| is(ty, &[Kind::Number, Kind::Value, Kind::Text]);
        Some(match (value, wanted) {
            (Ty::Unknown | Ty::Function(..), _) | (_, Ty::Unknown | Ty::Parameter { .. }) => Fit::Unknown,
            // `where T : struct`
            (value, Ty::Outside(Origin::Named(name))) if *name == Name::new("struct") => {
                self.is_value_type(value).map_or(Fit::Unknown, only_if)
            }
            (_, wanted) if is(wanted, &[Kind::Any]) => Fit::Yes,
            // `null`
            (Ty::Plain, Ty::Pointer(_)) => Fit::Yes,
            (Ty::Plain, wanted) => self.is_value_type(wanted).map_or(Fit::Unknown, |is_value| only_if(!is_value)),
            (Ty::Parameter { constraint, .. }, wanted) => {
                self.csharp_takes(constraint, wanted, is_receiver).clamp(Fit::Unknown, Fit::Yes)
            }
            (value, Ty::Pointer(of)) if !is_receiver => self.csharp_takes(value, of, false).min(Fit::Yes),
            // Nobody works out which number can stand for another one.
            (value, wanted) if !is_receiver && is(value, &[Kind::Number]) && is(wanted, &[Kind::Number]) => {
                Fit::Unknown
            }
            (value, wanted) if is_basic(value) && (is_basic(wanted) || matches!(wanted, Ty::Pointer(_))) => Fit::No,
            // `IBox<Square>` can stand for `IBox<Shape>` if the interface says so.
            (Ty::Applied(of, _), Ty::Applied(other, _)) if of.is_same(other) && of.thing().is_some() => Fit::Unknown,
            // `Square[]` can stand for `IEnumerable<Shape>`, and for `IList<Shape>` only sometimes.
            (value, Ty::Applied(of, args))
                if Csharp(self).is_list(wanted)
                    && (matches!(value, Ty::Sequence(_)) || kind(value).is_some() && !is(value, &[Kind::Text])) =>
            {
                let fit = self.csharp_takes(&Csharp(self).each(value), &args[0], true);
                let is_any = self.is_same_type(of, &platform("IEnumerable`1", []));
                fit.min(if is_any { Fit::Yes } else { Fit::Unknown })
            }
            _ => return None,
        })
    }

    /// The same by what stands above the type of the value.
    fn takes_above(&self, value: &Ty<'g>, wanted: &Ty<'g>, is_receiver: bool) -> Fit {
        let is_of_project = |ty: &Ty<'g>| ty.clone().unapplied().thing().is_some();
        // The project can say how to convert values of its types, and `0` stands for a value of every enum.
        let is_converted =
            || !self.reader.is_trusting && !self.reader.extensions(self.unit, Name::new(CONVERSION)).found.is_empty();
        let is_number = matches!(kind(value), Some((Kind::Number, _)));
        let unrelated = if !is_receiver && (is_number || is_converted()) { Fit::Unknown } else { Fit::No };
        // No type of a package extends one of the project.
        let outside = if is_of_project(wanted) { unrelated } else { Fit::Unknown };
        if !is_of_project(value) {
            return outside;
        }
        // A class can extend one of a package that says how to become a text or a number, but hardly any does.
        let is_basic = matches!(kind(wanted), Some((Kind::Text | Kind::Number | Kind::Value, _)));
        let outside = if self.reader.is_trusting && is_basic { Fit::No } else { outside };
        let above = Csharp(self).further_above(value);
        let fits = above.iter().map(|base| self.csharp_plain(base)).map(|base| {
            let own = self.takes_itself(&base, wanted, true);
            own.unwrap_or(if is_of_project(&base) { Fit::No } else { outside })
        });
        fits.max().unwrap_or(Fit::No).clamp(unrelated, Fit::Yes)
    }

    /// How much stands against an argument for a parameter, for whoever wants the most likely of several methods.
    pub(super) fn unlikeliness(&self, arg: &Written<'g>, param: &Written<'g>) -> usize {
        const MAYBE: usize = 4;
        let named = |ty: &Ty<'g>| match if let Ty::Applied(of, _) = ty { of.as_ref() } else { ty } {
            Ty::Outside(Origin::Named(name)) => Some(*name),
            Ty::Sequence(_) => Some(Name::new("[]")),
            _ => None,
        };
        let wanted = self.csharp_plain(&self.eval_value(*param));
        if Csharp(self).is_function_value(arg) {
            let is_other = named(&wanted).is_some() && self.function_of(&wanted).is_none();
            return if is_other { UNLIKELY } else { MAYBE };
        }
        let value = self.csharp_plain(&self.eval_value(*arg));
        match self.csharp_takes(&value, &wanted, false) {
            Fit::Same => return 0,
            // `T` stands for exactly the type of the value.
            _ if matches!(wanted, Ty::Parameter { .. }) => return 2,
            Fit::Yes => return 3,
            _ => {}
        }
        let Some((own, asked)) = named(&value).zip(named(&wanted)) else { return MAYBE };
        let interface = param.type_text().and_then(|text| text.strip_prefix('I'));
        match interface.filter(|rest| rest.starts_with(char::is_uppercase)) {
            _ if own == asked => 1,
            // `DbConnection` has `IDbConnection`, as the names say.
            Some(rest) if Name::new(rest) == own => 1,
            // A class of a package can have any interface of one.
            Some(_) if kind(&value).is_none() && !matches!(value, Ty::Sequence(_)) => 16,
            _ => UNLIKELY,
        }
    }

    /// What a function type takes and gives back, one of .NET or one of the project. Nothing for any other type.
    fn function_of(&self, ty: &Ty<'g>) -> Option<(Vec<Ty<'g>>, Ty<'g>)> {
        let ty = self.csharp_plain(ty);
        let Some((kind, given)) = kind(&ty) else {
            let (_, symbol) = ty.clone().unapplied().thing()?;
            let item = self.item_of(symbol?).filter(|item| item.kind == DeclKind::Type)?;
            let id = item.signature?;
            let own = |of: Ty<'g>| Csharp(self).for_owner(&ty, &item, of);
            let takes = item.place.list(item.place.signature(id).params).map(|param| own(self.eval_value(param)));
            return Some((takes.collect(), own(self.results(item.place, id))));
        };
        Some(match (kind, given) {
            (Kind::Function, [takes @ .., gives]) => (takes.to_vec(), gives.clone()),
            (Kind::Action, takes) => (takes.to_vec(), Ty::Plain),
            (Kind::Test, [of]) => (vec![of.clone()], platform("bool", [])),
            (Kind::Comparison, [of]) => (vec![of.clone(), of.clone()], platform("int", [])),
            (Kind::Handler, [of]) => (vec![platform("object", []), of.clone()], Ty::Plain),
            (Kind::Quoted, [of]) => return self.function_of(of),
            _ => return None,
        })
    }

    /// Whether a function literal, or a method that code passes on by its name, can stand for a type.
    pub(super) fn takes_function(&self, literal: Option<SignatureId>, wanted: &Ty<'g>) -> Fit {
        let is_other = if let Some((takes, _)) = self.function_of(wanted) {
            literal
                .and_then(|id| self.facts.signatures[id].max_args)
                .is_some_and(|most| usize::from(most) != takes.len())
        } else {
            let wanted = self.csharp_plain(wanted);
            let is_known = kind(&wanted).is_some_and(|(kind, _)| !matches!(kind, Kind::Any | Kind::Quoted));
            let of = wanted.unapplied();
            is_known || matches!(of, Ty::Sequence(_)) || of.thing().is_some()
        };
        if is_other {
            Fit::No
        } else {
            Fit::Unknown
        }
    }

    /// Whether a value of the type can be called like a function. Nobody knows it of a type from a package, which has some for
    /// functions as well: `RequestDelegate next`.
    pub(super) fn csharp_can_run(&self, ty: &Ty<'g>) -> Fit {
        if self.function_of(ty).is_some() {
            return Fit::Yes;
        }
        let ty = self.csharp_plain(ty);
        let is_other = match &ty {
            Ty::Sequence(_) | Ty::Pointer(_) => true,
            Ty::Applied(of, _) if is_tuple(of) => true,
            ty => kind(ty).is_some() || ty.clone().unapplied().thing().is_some(),
        };
        if is_other {
            Fit::No
        } else {
            Fit::Unknown
        }
    }

    /// What a call of a value gives.
    fn given_by(&self, ty: &Ty<'g>) -> Ty<'g> {
        self.function_of(ty).map_or_else(|| lost_in(&self.csharp_plain(ty)), |(_, gives)| gives)
    }

    /// What stands at a place in something: in a collection, in a tuple, or among what a function asks for.
    pub(crate) fn csharp_element(&self, at: Written<'g>, of: &Ty<'g>, part: Part) -> Ty<'g> {
        let callee = name_in(self.facts, at.id().2).filter(|_| at.is_own());
        let (Part::Nth(place), Some(id)) = (part, callee) else { return Csharp(self).part(of, part) };
        let NameShape { name, usage, of: before, .. } = at.name(id);
        let item = match usage {
            Usage::Construct(_) => self.csharp_constructor(&of.clone().value(), usage),
            Usage::Call(_) => match self.meaning(at, id) {
                Resolution::External => {
                    return self.asked_outside(id, name, before.map(|of| self.eval(at.at(of))), place);
                }
                found => self.item_behind(found),
            },
            _ => return Csharp(self).part(of, part),
        };
        match item {
            Some(item) if item.kind == DeclKind::Variable => Csharp(self).part(of, part),
            Some(item) => Csharp(self).asked(id, &item, place as usize),
            None => Ty::Unknown,
        }
    }

    /// The constructor that runs for a type if only one can.
    fn csharp_constructor(&self, ty: &Ty<'g>, usage: Usage) -> Option<Item<'g>> {
        match self.csharp_constructed(ty, usage) {
            Said::Here(Resolution::Target(symbol)) => self.item_of(symbol),
            _ => None,
        }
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
        written.map_or(Ty::Unknown, |written| Csharp(self).for_owner(ty, &item, self.eval_value(written)))
    }

    /// What a call gives back.
    pub(crate) fn csharp_called(&self, at: Written<'g>, callee: TermId, args: List) -> Ty<'g> {
        // A query over anything but a collection can run a `Select` of the project, which gives whatever it likes.
        if let Term::BuiltIn(_) = at.at(callee).term() {
            let mut each = at.list(args).map(|value| self.eval_value(value));
            let is_known = |of: &Ty<'g>| Csharp(self).is_list(of) || !matches!(Csharp(self).each(of), Ty::Unknown);
            return each.next().filter(is_known).and(each.next()).unwrap_or(Ty::Unknown);
        }
        let Some(id) = name_in(self.facts, callee).filter(|_| at.is_own()) else {
            return self.given_by(&self.eval_value(at.at(callee)));
        };
        let NameShape { name, of: before, .. } = at.name(id);
        match self.meaning(at, id) {
            Resolution::External => {
                let before = before.map(|of| self.eval(at.at(of)));
                self.given_outside(name, before, &Csharp(self).given_types(id), &at.list(args).collect::<Vec<_>>())
            }
            found => match self.item_behind(found) {
                Some(item) if item.kind == DeclKind::Function => Csharp(self).result(id, &item),
                Some(_) => self.given_by(&self.eval_value(at.at(callee))),
                None => Ty::Unknown,
            },
        }
    }

    /// What a text, a number or a date has under a name, or its type.
    fn of_basic(&self, before: &Ty<'g>, name: Name) -> Option<Ty<'g>> {
        let ty = self.csharp_plain(&before.clone().value());
        let (Kind::Text | Kind::Number | Kind::Value, _) = kind(&ty)? else { return None };
        OF_BASICS.get(&name).map(|(gives, _)| Csharp(self).produced(ty, *gives, &[]))
    }

    /// What a method of a package gives back.
    fn given_outside(&self, name: Name, before: Option<Ty<'g>>, types: &[Ty<'g>], args: &[Written<'g>]) -> Ty<'g> {
        let value =
            before.as_ref().filter(|before| !matches!(before, Ty::TypeName(_))).map(|value| self.csharp_plain(value));
        match value.as_ref() {
            Some(_) if is(name, &["ToString"]) => return platform("string", []),
            // `Enum.GetName(color)`
            None if before.is_some() && is(name, &["GetName"]) => return platform("string", []),
            Some(Ty::Pointer(of)) if is(name, &["GetValueOrDefault"]) => return of.as_ref().clone(),
            Some(value) if is(name, &["ConfigureAwait"]) => return value.clone(),
            _ => {}
        }
        if let Some(ty) = before.as_ref().and_then(|before| self.of_basic(before, name)) {
            return ty;
        }
        let each = || value.as_ref().map(|value| Csharp(self).each(value)).filter(|each| !matches!(each, Ty::Unknown));
        let known = match types {
            [only] if OF_NAMED_TYPES.contains_key(&name) => OF_NAMED_TYPES.get(&name).zip(Some(only.clone())),
            _ => OF_SEQUENCES.get(&name).zip(each()),
        };
        if let Some(((gives, is_async), each)) = known {
            let ty = Csharp(self).produced(each, *gives, args);
            return if *is_async { platform("Task`1", [ty]) } else { ty };
        }
        let is_told =
            |arg: &Written<'g>| matches!(arg.term(), Term::Function(_)) || self.eval_value(*arg).touches_project();
        if before.iter().chain(types).any(Ty::touches_project) || args.iter().any(is_told) {
            Ty::Unknown
        } else {
            Ty::Outside(Origin::Closed)
        }
    }

    /// What a method of a package asks for at a place: a function that gets each value of a sequence, or such a value.
    fn asked_outside(&self, id: UseId, name: Name, before: Option<Ty<'g>>, place: u32) -> Ty<'g> {
        let Some(before) = before else { return Ty::Unknown };
        if !matches!(before, Ty::TypeName(_)) {
            let value = self.csharp_plain(&before);
            let each = Csharp(self).each(&value);
            if is_of_every_sequence(name) && !matches!(each, Ty::Unknown) {
                if place == 0 {
                    let is_one = is(name, &["Append", "Contains", "IndexOf", "Prepend", "Remove"]);
                    return Csharp(self).mapped(each, is_one);
                }
                // `GroupBy(box => box.Size, (size, boxes) => ..)`: the first function decides what a second one gets, unless
                // that takes one value alone.
                let given =
                    Csharp(self).call(id).and_then(|call| call.args.get(place as usize).map(|(_, arg)| arg.term()));
                let takes_one =
                    matches!(given, Some(Term::Function(own)) if self.facts.signatures[own].params.range().len() == 1);
                let is_known = takes_one || is(name, &["SelectMany"]);
                return if is_known { platform("Action`2", [each]) } else { Ty::Unknown };
            }
            const TAKING: [&str; 8] =
                ["Add", "AddAsync", "Enqueue", "Push", "TryDequeue", "TryPeek", "TryPop", "TryTake"];
            match (kind(&value), place) {
                (Some((Kind::Map, [_, held])), 1) if is(name, &["Add", "TryAdd", "TryGetValue", "TryRemove"]) => {
                    return held.clone();
                }
                (Some((Kind::List | Kind::Lists, [held])), 0) if is(name, &TAKING) => return held.clone(),
                (Some((Kind::List, [held])), 0) if is(name, &["Sort"]) => {
                    return platform("Comparison`1", [held.clone()]);
                }
                _ => {}
            }
        }
        // Another argument can say what this one gets.
        if before.touches_project() || Csharp(self).has_told_others(id, place as usize) {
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
        let ty = Ty::Outside(Origin::Named(WORD_OF.get(&name).copied().unwrap_or(name)));
        let before = match usage {
            Usage::Type | Usage::Qualifier | Usage::Construct(_) if given.is_empty() => return ty.type_name(),
            Usage::Type | Usage::Qualifier | Usage::Construct(_) => {
                return Ty::Applied(Rc::new(ty), given.into()).type_name();
            }
            // The method itself. Calls ask for what it takes and gives.
            Usage::Call(_) => return Ty::Outside(Origin::Closed),
            _ => before,
        };
        let Some(before) = before else {
            // One that a type around has from a package can be a value of any type. Otherwise a type has the name.
            return if self.can_inherit(id) { Ty::Unknown } else { ty.type_name() };
        };
        if let Some(ty) = self.of_basic(before, name) {
            return ty;
        }
        let value = self.csharp_plain(before);
        let many = |of: &Ty<'g>| platform("IEnumerable`1", [of.clone()]);
        match (&value, kind(&value)) {
            (Ty::Pointer(of), _) if is(name, &["Value"]) => of.as_ref().clone(),
            (Ty::Applied(of, given), None) if is_tuple(of) => {
                let own = (1..).zip(given.iter()).find(|(at, _)| Name::new(&format!("Item{at}")) == name);
                own.map_or(Ty::Unknown, |(_, ty)| ty.clone())
            }
            (_, Some((Kind::Holder, [held]))) if is(name, &["Result", "Value"]) => held.clone(),
            (_, Some((Kind::Pair, [_, held]))) if is(name, &["Value"]) => held.clone(),
            (_, Some((Kind::Pair | Kind::Group, [key, _]))) if is(name, &["Key"]) => key.clone(),
            (_, Some((Kind::Map, [key, _]))) if is(name, &["Keys"]) => many(key),
            (_, Some((Kind::Map, [_, held]))) if is(name, &["Values"]) => many(held),
            _ => lost_in(&value.value()),
        }
    }
}
