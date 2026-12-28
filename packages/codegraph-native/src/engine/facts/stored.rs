//! Facts as bytes, for a store that outlives the process.
//!
//! The bytes are the fields in the order written below, without names, versions or padding. They mean nothing to another
//! build of the engine, so a store keeps them under the hash of the sources that `build.rs` makes.

use super::*;

/// Bytes that a store owns.
pub(crate) type Bytes = Arc<dyn AsRef<[u8]> + Send + Sync>;

pub(crate) trait Stored: Sized {
    fn put(&self, out: &mut Vec<u8>);
    /// Nothing if the bytes end too early or mean no such value.
    fn take(from: &mut &[u8]) -> Option<Self>;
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
impl Stored for u32 {
    fn put(&self, out: &mut Vec<u8>) {
        let mut left = *self;
        while left > 0x7F {
            out.push(left as u8 | 0x80);
            left >>= 7;
        }
        out.push(left as u8);
    }

    fn take(from: &mut &[u8]) -> Option<Self> {
        let mut value = 0;
        for shift in (0..Self::BITS).step_by(7) {
            let byte = u8::take(from)?;
            value |= Self::from(byte & 0x7F) << shift;
            if byte <= 0x7F {
                return Some(value);
            }
        }
        None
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
    Flags as u32: |flags| flags.0, |bits| Some(Self(bits));
    Language as Box<str>: |language| language.id().into(), |id| Self::from_id(&id);
    Meaning as u8: |meaning| meaning.0, |bits| Some(Self(bits));
    Marks as u8: |marks| marks.0, |bits| Some(Self(bits));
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
    NameText: |name| &name.text, |text| Self { name: Name::new(text), text: text.into() };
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

impl<A: Stored, B: Stored> Stored for (A, B) {
    fn put(&self, out: &mut Vec<u8>) {
        self.0.put(out);
        self.1.put(out);
    }

    fn take(from: &mut &[u8]) -> Option<Self> {
        Some((A::take(from)?, B::take(from)?))
    }
}

impl<T: Stored> Stored for Later<T> {
    fn put(&self, out: &mut Vec<u8>) {
        (**self).put(out);
    }

    fn take(from: &mut &[u8]) -> Option<Self> {
        T::take(from).map(Self::from)
    }
}

impl FileFacts {
    /// Leaves the details where these facts start in the bytes of a store, until somebody asks for them.
    pub(crate) fn leave_details(&mut self, bytes: Bytes, at: usize) {
        let read = move || Details::take(&mut &(*bytes).as_ref()[at..]).expect("they were read there before");
        self.details = Later::new(Box::new(read));
    }

    /// Works out the details now.
    pub(crate) fn read_details(&self) {
        Later::force(&self.details);
    }
}

fn put_all<T: Stored>(items: &[T], out: &mut Vec<u8>) {
    (items.len() as u32).put(out);
    items.iter().for_each(|item| item.put(out));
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
            items.push(T::take(from)?);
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

stored_fields! {
    List { start, len }
    Scope { parent, span, kind, container, unnamed, is_discarded, decl, body, opening }
    Decl {
        name, span, doc, kind, meaning, flags, scope, container, path, stable, visible_from, typing, signature, narrows,
        implementation
    }
    Use { name, span, scope, place, usage, lexical, opened, is_spaced }
    Signature { receiver, params, results, min_args, max_args }
    Base { of, kind, term, at, scope, place }
    Constraint { decl, first, end, term }
    Import {
        from, kind, local, local_span, imported_span, type_only, by_require, scope, is_rebound, standing, place
    }
    Among { each, is_open }
    Tag { label, parameter, marks }
    Export { name, target, type_only, is_kept }
    // The details come first, so that everybody knows where they start.
    FileFacts {
        details, language, lines, names, bases, imports, exports, errors, package, build_tag, is_module, is_opaque,
        passes_on, is_untyped, shares, note
    }
    Details {
        scopes, decls, uses, terms, lists, tags, among, signatures, constraints, documented, quotes, given, derived,
        by_stable
    }
}

stored_variants! {
    ScopeKind { 0 Module, 1 Namespace, 2 Function, 3 Block, 4 Head, 5 Type }
    Unnamed { 0 Function, 1 Arrow, 2 Lambda }
    Opening { 0 MembersOf(term), 1 ReceiverOfArgument { call, argument }, 2 Unsaid }
    DeclKind { 0 Function, 1 Class, 2 Interface, 3 Type, 4 Enum, 5 Namespace, 6 Variable, 7 Label }
    Typing { 0 Unknown, 1 Written(term), 2 Value(term) }
    Place {
        0 Declaration(decl), 1 Bare, 2 Member(term), 3 Key(term), 4 Import(import), 5 ImportAlias(import),
        6 ExportAlias(export), 7 ReExport(export), 8 Label, 9 Excluded(why), 10 Unplaced,
        11 KeyOrName(term), 12 Argument(term), 13 Also(term), 14 Address(import)
    }
    Binder { 0 Decl(decl), 1 Import(import), 2 Stars { from, sure, to } }
    Standing { 0 Sole, 1 Shared, 2 Replaced }
    Exclusion { 0 Blank, 1 PackageClause, 2 Description, 3 LoaderOption }
    Usage { 0 Read, 1 Write, 2 Call(args), 3 Construct(args), 4 Type, 5 Qualifier, 6 Either, 7 ElementName, 8 Perhaps, 9 Listed, 10 Decorator }
    Lexical { 0 Free, 1 Local(decl), 2 Import(import), 3 Unsure, 4 Among(among) }
    Literal { 0 String, 1 Number, 2 Bool, 3 Nothing, 4 Other }
    Part { 0 Key, 1 Value, 2 Each, 3 Nth(at) }
    Term {
        0 Unknown, 1 Name(name), 2 This { class, instance }, 3 Literal(literal), 4 Call { callee, args },
        5 Construct(of, args), 6 Cast(term), 7 Element { of, part }, 8 Item { of, index, count }, 9 Address(term),
        10 Dereference(term), 11 Either(left, right), 12 Await(term), 13 Function(signature), 14 Inline(path),
        15 Pointer(term), 16 Sequence(term), 17 Channel(term), 18 Map(key, value), 19 Union(list),
        20 Applied { base, args }, 21 TypeOf(term), 22 Loaded(import), 23 Exports, 24 OneOf(list),
        25 ConstraintOf { base, index }
    }
    BaseKind { 0 Embeds, 1 Extends, 2 Implements, 3 Same, 4 Defines, 5 Joins, 6 Adds }
    ImportKind { 0 Namespace, 1 Named(name), 2 Default, 3 Whole, 4 Star, 5 Effect, 6 Dynamic, 7 Around }
    ExportTarget { 0 Local(name), 1 From { from, imported }, 2 Namespace { from }, 3 Star { from }, 4 Own(decl), 5 Open }
    BuildTag { 0 Is(tag), 1 Not(tag), 2 Other(tag), 3 Test }
}
