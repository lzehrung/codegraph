//! Facts as bytes, for a store that outlives the process.
//!
//! The bytes are the fields in the order written below, without names, versions or padding. They mean nothing to another
//! build of the engine, so a store keeps them under the hash of the sources that `build.rs` makes.

use std::fmt;
use std::sync::OnceLock;

use super::builder::ROOT_PATH;
use super::*;

/// Bytes that somebody else can have as well, such as a store.
pub(crate) type Bytes = Arc<dyn AsRef<[u8]> + Send + Sync>;

pub(crate) trait Stored: Sized {
    fn put(&self, out: &mut Vec<u8>);
    /// Nothing if the bytes end too early or mean no such value.
    fn take(from: &mut &[u8]) -> Option<Self>;

    /// The same for one in a list, which can leave out what follows from the one before it.
    fn put_after(&self, _last: Option<&Self>, out: &mut Vec<u8>) {
        self.put(out);
    }

    fn take_after(_last: Option<&Self>, from: &mut &[u8]) -> Option<Self> {
        Self::take(from)
    }
}

impl Stored for u8 {
    fn put(&self, out: &mut Vec<u8>) {
        out.push(*self);
    }

    fn take(from: &mut &[u8]) -> Option<Self> {
        let (first, rest) = from.split_first()?;
        *from = rest;
        Some(*first)
    }
}

/// Seven bits in each byte, because most numbers are small.
pub(super) fn put_varint(mut left: u64, out: &mut Vec<u8>) {
    while left > 0x7F {
        out.push(left as u8 | 0x80);
        left >>= 7;
    }
    out.push(left as u8);
}

pub(super) fn take_varint(from: &mut &[u8], width: u32) -> Option<u64> {
    let mut value = 0;
    for shift in (0..width).step_by(7) {
        let byte = u8::take(from)?;
        value |= u64::from(byte & 0x7F) << shift;
        if byte <= 0x7F {
            return (value >> width == 0).then_some(value);
        }
    }
    None
}

impl Stored for u32 {
    fn put(&self, out: &mut Vec<u8>) {
        put_varint(u64::from(*self), out);
    }

    fn take(from: &mut &[u8]) -> Option<Self> {
        take_varint(from, Self::BITS).map(|value| value as u32)
    }
}

/// A hash, which has no small values.
impl Stored for u64 {
    fn put(&self, out: &mut Vec<u8>) {
        out.extend(self.to_le_bytes());
    }

    fn take(from: &mut &[u8]) -> Option<Self> {
        let (first, rest) = from.split_first_chunk()?;
        *from = rest;
        Some(Self::from_le_bytes(*first))
    }
}

/// What is written as another value.
macro_rules! stored_as {
    ($($type:ty as $other:ty: $to:expr, $back:expr;)+) => { $(
        impl Stored for $type {
            fn put(&self, out: &mut Vec<u8>) {
                let to: fn(&Self) -> $other = $to;
                to(self).put(out);
            }

            fn take(from: &mut &[u8]) -> Option<Self> {
                let back: fn($other) -> Option<Self> = $back;
                back(Stored::take(from)?)
            }
        }
    )+ };
}

stored_as! {
    bool as u8: |yes| (*yes).into(), |byte| Some(byte != 0);
    u16 as u32: |count| (*count).into(), |count| count.try_into().ok();
    Span as (u32, u32): |span| (span.start, span.end - span.start), |(start, len)| {
        Some(Self { start, end: start.checked_add(len)? })
    };
    LineStarts as (Vec<u32>, u32): |lines| lines.parts(), |(starts, len)| Some(Self::from_parts(starts, len));
    Language as Box<str>: |language| language.id().into(), |id| Self::from_id(&id);
    Meaning as u8: |meaning| meaning.0, |bits| Some(Self(bits));
    Marks as u16: |marks| marks.0, |bits| Some(Self(bits));
}

/// What is no more than its text.
macro_rules! stored_text {
    ($($type:ty: $text:expr, $back:expr;)+) => { $(
        impl Stored for $type {
            fn put(&self, out: &mut Vec<u8>) {
                let text: fn(&Self) -> &str = $text;
                (text(self).len() as u32).put(out);
                out.extend(text(self).as_bytes());
            }

            fn take(from: &mut &[u8]) -> Option<Self> {
                let len = u32::take(from)? as usize;
                let (text, rest) = from.split_at_checked(len)?;
                *from = rest;
                std::str::from_utf8(text).ok().map($back)
            }
        }
    )+ };
}

stored_text! {
    Box<str>: |text| text, |text| text.into();
    Arc<str>: |text| text, |text| text.into();
}

impl<T> Stored for Id<T> {
    fn put(&self, out: &mut Vec<u8>) {
        (self.index() as u32).put(out);
    }

    fn take(from: &mut &[u8]) -> Option<Self> {
        Some(Self::new(u32::take(from)? as usize))
    }
}

impl<T: Stored> Stored for Option<T> {
    fn put(&self, out: &mut Vec<u8>) {
        self.is_some().put(out);
        self.iter().for_each(|value| value.put(out));
    }

    fn take(from: &mut &[u8]) -> Option<Self> {
        Some(if bool::take(from)? { Some(T::take(from)?) } else { None })
    }
}

/// How long each text is, and then all of them.
impl Stored for Names {
    fn put(&self, out: &mut Vec<u8>) {
        (self.ends.len() as u32).put(out);
        let starts = std::iter::once(&0).chain(&self.ends);
        self.ends.iter().zip(starts).for_each(|(end, start)| (end - start).put(out));
        out.extend_from_slice(self.texts.as_bytes());
        // Of a few names the text is not all that they are known by.
        let is_other = |(id, name): &(NameId, Name)| Name::new(self.text(*id)) != *name;
        self.iter().filter(is_other).map(|(id, name)| (id.index() as u32, name.0)).collect::<Vec<_>>().put(out);
    }

    fn take(from: &mut &[u8]) -> Option<Self> {
        let lens = Vec::<u32>::take(from)?;
        let (texts, rest) = from.split_at_checked(lens.iter().map(|len| *len as usize).sum())?;
        *from = rest;
        let mut texts = std::str::from_utf8(texts).ok()?;
        let mut names = Self::default();
        for len in lens {
            let (text, others) = texts.split_at_checked(len as usize)?;
            names.push(Name::new(text), text);
            texts = others;
        }
        for (at, known) in Vec::<(u32, u64)>::take(from)? {
            *names.names.get_mut(at as usize)? = Name(known);
        }
        names.shrink();
        Some(names)
    }
}

impl<T: Stored> Stored for Arc<T> {
    fn put(&self, out: &mut Vec<u8>) {
        (**self).put(out);
    }

    fn take(from: &mut &[u8]) -> Option<Self> {
        T::take(from).map(Self::new)
    }
}

impl<A: Stored, B: Stored> Stored for (A, B) {
    fn put(&self, out: &mut Vec<u8>) {
        self.0.put(out);
        self.1.put(out);
    }

    fn take(from: &mut &[u8]) -> Option<Self> {
        Some((A::take(from)?, B::take(from)?))
    }
}

/// All facts of a file as bytes, a third of the room that they take otherwise.
#[derive(Clone)]
pub(crate) struct AtRest {
    pub bytes: Bytes,
    /// Where they start.
    pub at: usize,
}

impl AtRest {
    pub(crate) fn as_slice(&self) -> &[u8] {
        &(*self.bytes).as_ref()[self.at..]
    }
}

/// The details of a file, or the bytes that have them.
pub(crate) struct Later {
    read: OnceLock<Box<Details>>,
    at_rest: Option<AtRest>,
}

impl From<Details> for Later {
    fn from(details: Details) -> Self {
        Self { read: Box::new(details).into(), at_rest: None }
    }
}

impl Deref for Later {
    type Target = Details;

    fn deref(&self) -> &Details {
        self.read.get_or_init(|| {
            let at_rest = self.at_rest.as_ref().expect("the bytes have what is not here");
            // They stand in front of the other facts.
            Box::new(Details::take(&mut at_rest.as_slice()).expect("this engine wrote them"))
        })
    }
}

impl DerefMut for Later {
    fn deref_mut(&mut self) -> &mut Details {
        let _: &Details = self;
        self.read.get_mut().expect("just read")
    }
}

/// A copy of the facts around them has none of the details that somebody has read.
impl Clone for Later {
    fn clone(&self) -> Self {
        Self { read: OnceLock::new(), at_rest: self.at_rest.clone() }
    }
}

impl fmt::Debug for Later {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        (**self).fmt(formatter)
    }
}

impl Stored for Later {
    fn put(&self, out: &mut Vec<u8>) {
        (**self).put(out);
    }

    fn take(from: &mut &[u8]) -> Option<Self> {
        Details::take(from).map(Self::from)
    }
}

impl FileFacts {
    pub(crate) fn to_rest(&self) -> AtRest {
        let mut bytes = Vec::new();
        self.put(&mut bytes);
        bytes.shrink_to_fit();
        AtRest { bytes: Arc::new(bytes), at: 0 }
    }

    pub(crate) fn from_rest(at_rest: &AtRest) -> Self {
        Self::take(&mut at_rest.as_slice()).expect("this engine wrote them")
    }

    /// The same with all details at hand.
    pub(crate) fn opened(&self) -> Self {
        // They stand in front of the other facts.
        let details = self.at_rest().and_then(|at_rest| Details::take(&mut at_rest.as_slice()));
        Self { details: details.expect("only a file at rest is opened").into(), ..self.clone() }
    }

    pub(crate) fn bytes_at_rest(&self) -> usize {
        self.at_rest().map_or(0, |at_rest| at_rest.as_slice().len())
    }

    /// The same with the details left to the bytes that have them.
    pub(crate) fn closed(&self, at_rest: AtRest) -> Self {
        Self { details: Later { read: OnceLock::new(), at_rest: Some(at_rest) }, ..self.clone() }
    }

    /// The bytes that have the details, if they are not here.
    pub(crate) fn at_rest(&self) -> Option<&AtRest> {
        self.details.at_rest.as_ref()
    }

    /// Whether somebody asked these facts for a detail that only the bytes have. Then it stays here for good.
    #[cfg(test)]
    pub(crate) fn is_opened(&self) -> bool {
        self.at_rest().is_some() && self.details.read.get().is_some()
    }
}

fn put_all<T: Stored>(items: &[T], out: &mut Vec<u8>) {
    (items.len() as u32).put(out);
    let mut last = None;
    for item in items {
        item.put_after(last, out);
        last = Some(item);
    }
}

impl<T: Stored> Stored for Vec<T> {
    fn put(&self, out: &mut Vec<u8>) {
        put_all(self, out);
    }

    fn take(from: &mut &[u8]) -> Option<Self> {
        let len = u32::take(from)? as usize;
        // Every item takes a byte at least.
        let mut items = Self::with_capacity(len.min(from.len()));
        for _ in 0..len {
            items.push(T::take_after(items.last(), from)?);
        }
        Some(items)
    }
}

impl<T: Stored> Stored for Arena<T> {
    fn put(&self, out: &mut Vec<u8>) {
        put_all(self.as_slice(), out);
    }

    fn take(from: &mut &[u8]) -> Option<Self> {
        Some(Vec::take(from)?.into())
    }
}

/// Every field of a struct. A new one that is missing here does not compile.
macro_rules! stored_fields {
    ($($type:ty { $($field:ident),+ })+) => { $(
        impl Stored for $type {
            fn put(&self, out: &mut Vec<u8>) {
                let Self { $($field),+ } = self;
                $($field.put(out);)+
            }

            fn take(from: &mut &[u8]) -> Option<Self> {
                Some(Self { $($field: Stored::take(from)?),+ })
            }
        }
    )+ };
}

/// Every variant of an enum with its number. A new one that is missing here does not compile, nor does a number that
/// two of them have.
macro_rules! stored_variants {
    ($($type:ty { $($number:literal $variant:ident $(($($item:ident),+))? $({ $($field:ident),+ })?),+ })+) => { $(
        impl Stored for $type {
            fn put(&self, out: &mut Vec<u8>) {
                match self {
                    $(Self::$variant $(($($item),+))? $({ $($field),+ })? => {
                        out.push($number);
                        $($($item.put(out);)+)?
                        $($($field.put(out);)+)?
                    })+
                }
            }

            #[deny(unreachable_patterns)]
            fn take(from: &mut &[u8]) -> Option<Self> {
                Some(match u8::take(from)? {
                    $($number => {
                        $($(let $item = Stored::take(from)?;)+)?
                        Self::$variant $(($($item),+))? $({ $($field: Stored::take(from)?),+ })?
                    })+
                    _ => return None,
                })
            }
        }
    )+ };
}

/// Every field of the rows that make up most of a file. The later ones mostly are as usual, which can also mean as in the
/// row before. A number in front has a bit for each that is not, and only those are written.
macro_rules! stored_rows {
    ($($type:ident after $last:ident { $($field:ident),+; $($rare:ident = $usual:expr),+ })+) => { $(
        impl Stored for $type {
            fn put(&self, out: &mut Vec<u8>) {
                self.put_after(None, out);
            }

            fn take(from: &mut &[u8]) -> Option<Self> {
                Self::take_after(None, from)
            }

            fn put_after(&self, $last: Option<&Self>, out: &mut Vec<u8>) {
                let Self { span, $($field,)+ $($rare),+ } = self;
                let rare = [$(*$rare != $usual),+];
                rare.iter().rev().fold(0, |bits, is_rare| bits << 1 | u32::from(*is_rare)).put(out);
                span.start.wrapping_sub($last.map_or(0, |last| last.span.start)).put(out);
                (span.end - span.start).put(out);
                $($field.put(out);)+
                let mut rare = rare.into_iter();
                $(if rare.next() == Some(true) { $rare.put(out); })+
            }

            fn take_after($last: Option<&Self>, from: &mut &[u8]) -> Option<Self> {
                let mut bits = u32::take(from)?;
                let start = u32::take(from)?.wrapping_add($last.map_or(0, |last| last.span.start));
                let span = Span { start, end: start.checked_add(u32::take(from)?)? };
                $(let $field = &Stored::take(from)?;)+
                $(
                    let $rare = if bits & 1 == 1 { Stored::take(from)? } else { $usual };
                    bits >>= 1;
                )+
                (bits == 0).then_some(Self { span, $($field: *$field,)+ $($rare),+ })
            }
        }
    )+ };
}

stored_rows! {
    Use after last {
        name;
        lexical = Lexical::Free, place = Place::Bare, usage = Usage::Read, is_spaced = false,
        scope = last.map_or(ScopeId::new(0), |last| last.scope), opened = None,
        manner = Manner::Plain
    }
    Decl after last {
        name, kind, meaning, flags, stable;
        scope = last.map_or(ScopeId::new(0), |last| last.scope), typing = Typing::Unknown,
        path = DeclKind::side(*kind, own_file_path(*stable)), container = last.map_or(ROOT_PATH, |last| last.container),
        visible_from = 0, signature = None, doc = None, implementation = None, narrows = None
    }
    Scope after last {
        parent, kind, body;
        container = last.map_or(ROOT_PATH, |last| last.container), decl = None,
        unnamed = Unnamed::Function, opening = None, is_discarded = false
    }
}

stored_fields! {
    Forward { import, from, prefix, only, names }
    Projection { decl, owner, name, usage, flags, spelling }
    List { start, len }
    Signature { receiver, params, results, min_args, max_args, construct_only }
    Base { of, kind, term, at, scope, place }
    Constraint { decl, first, end, term }
    Import {
        from, kind, local, local_span, imported_span, type_only, way, scope, is_rebound, standing, place
    }
    Among { each, is_open }
    Tag { label, parameter, marks }
    Export { name, target, type_only, is_kept }
    // The details come first, so that everybody knows where they start.
    FileFacts {
        details, language, lines, names, bases, imports, exports, public_api, errors, package, build_tag, is_module, is_opaque,
        passes_on, is_untyped, shares, note
    }
    Details {
        scopes, decls, uses, terms, lists, tags, among, signatures, constraints, documented, quotes, also, given, derived,
        projections, use_names, conditions, by_stable, hints
    }
}

stored_variants! {
    PublicApi { 0 Implicit, 1 Unchecked, 2 Listed(names), 3 Forwards(clauses) }
    ScopeKind { 0 Module, 1 Namespace, 2 Function, 3 Block, 4 Head, 5 Type }
    Unnamed { 0 Function, 1 Arrow, 2 Lambda, 3 Closure, 4 Block }
    Opening { 0 MembersOf(term), 1 ReceiverOfArgument { call, argument }, 2 Unsaid, 3 Globs(import), 4 Implicit(name) }
    DeclKind { 0 Function, 1 Class, 2 Interface, 3 Type, 4 Enum, 5 Namespace, 6 Variable, 7 Label }
    Typing { 0 Unknown, 1 Written(term), 2 Value(term) }
    Place {
        0 Declaration(decl), 1 Bare, 2 Member(term), 3 Key(term), 4 Import(import), 5 ImportAlias(import),
        6 ExportAlias(export), 7 ReExport(export), 8 Label, 9 Excluded(why), 10 Unplaced,
        11 KeyOrName(term), 12 Argument(term), 13 Also(term), 14 Address(import), 15 Hint(term)
    }
    Binder { 0 Decl(decl), 1 Import(import), 2 Stars { from, sure, to } }
    Standing { 0 Sole, 1 Shared, 2 Replaced }
    Way { 0 Plain, 1 Require, 2 ForTests, 3 Within }
    Manner { 0 Plain, 1 Tentative, 2 Alone }
    Exclusion { 0 Blank, 1 PackageClause, 2 Description, 3 LoaderOption }
    ProjectedSpelling { 0 Source, 1 Derived, 2 Pinned }
    Usage { 0 Read, 1 Write, 2 Call(args), 3 Construct(args), 4 Type, 5 Qualifier, 6 Either, 7 ElementName, 8 Perhaps, 9 Listed, 10 Decorator, 11 Literal, 12 Named }
    Lexical { 0 Free, 1 Local(decl), 2 Import(import), 3 Unsure, 4 Among(among) }
    Literal { 0 String, 1 Number, 2 Bool, 3 Nothing, 4 Other }
    Part { 0 Key, 1 Value, 2 Each, 3 Nth(at), 4 Rest }
    Term {
        0 Unknown, 1 Name(name), 2 This { class, instance }, 3 Literal(literal), 4 Call { callee, args },
        5 Construct(of, args), 6 Cast(term), 7 Element { of, part }, 8 Item { of, index, count }, 9 Address(term),
        10 Dereference(term), 11 Either(left, right), 12 Await(term), 13 Function(signature), 14 Inline(path),
        15 Pointer(term), 16 Sequence(term), 17 Channel(term), 18 Map(key, value), 19 Union(list),
        20 Applied { base, args }, 21 TypeOf(term), 22 Loaded(import), 23 Exports, 24 OneOf(list),
        25 ConstraintOf { base, index }, 26 Receiver { method, value }, 27 InstanceSuper(base), 28 Space(path),
        29 BuiltIn(name), 30 Dispatch(owner, value), 31 After { call, value }, 32 WithTarget { value, target },
        33 Optional(inner), 34 Passed { call, argument, value }
    }
    BaseKind {
        0 Embeds, 1 Extends, 2 Implements, 3 Same, 4 Defines, 5 Joins, 6 Adds, 7 Opens, 8 ReceiverUse(name), 9 Forwards,
        10 Either, 11 Reads, 12 Prepends, 13 Singleton
    }
    ImportKind { 0 Namespace, 1 Named(name), 2 Default, 3 Whole, 4 Star, 5 Effect, 6 Dynamic, 7 Around }
    ExportTarget { 0 Local(name), 1 From { from, imported }, 2 Namespace { from }, 3 Star { from }, 4 Own(decl), 5 Open }
    BuildTag { 0 Is(tag), 1 Not(tag), 2 Other(tag), 3 Test }
    Condition { 0 Is(word), 1 Not(each), 2 Any(each), 3 All(each) }
}
