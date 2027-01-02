//! What names mean, one small project for each form, each with something of the same name that is not meant.

use super::super::support::{ask, Fixture};
use crate::engine::generation::Generation;

/// Asks for names, each by its file and a quote with a `|` in front of it. The answer is a quote of the declaration, whose
/// file is the first that has it, or what else is known. A likely answer has a `~` in front.
pub(super) fn check(files: &[(&str, &str)], expected: &[(&str, &str, &str)]) {
    let now = Fixture::new(files).now();
    let wrong = expected.iter().filter_map(|(path, quote, declared)| {
        let (found, wanted) = (meant(&now, files, path, quote), shown(files, declared));
        (found != wanted).then(|| format!("{path}: {quote} is {found}, not {wanted}"))
    });
    assert_eq!(wrong.collect::<Vec<_>>(), [""; 0]);
}

pub(super) fn text<'t>(files: &[(&str, &'t str)], path: &str) -> &'t str {
    files.iter().find(|(own, _)| *own == path).unwrap().1
}

fn meant(now: &Generation, files: &[(&str, &str)], path: &str, quote: &str) -> String {
    let found = ask(now, path, text(files, path), quote).join(" and ");
    // The other parts of a thing are left out, and what it could be is a likely answer.
    let first = found.split(" + ").next().unwrap_or_default().to_string();
    match first.strip_prefix("one of ") {
        Some(_) => likely(now, files, path, quote),
        None if first.starts_with("Unresolved") => likely(now, files, path, quote),
        None => first,
    }
}

fn likely(now: &Generation, files: &[(&str, &str)], path: &str, quote: &str) -> String {
    use super::super::support::{describe, file_id, offset_of};
    let file = file_id(now, path);
    let mut roles = now.facts(file).unwrap().uses_at(offset_of(path, text(files, path), quote));
    let found = roles.find_map(|id| now.likely(file, id));
    found.map_or("open".into(), |found| format!("~{}", describe(now, file, found)))
}

fn shown(files: &[(&str, &str)], declared: &str) -> String {
    let (likely, quote) = declared.strip_prefix('~').map_or(("", declared), |quote| ("~", quote));
    let plain = quote.replacen('|', "", 1);
    let Some((path, text)) = files.iter().find(|(_, text)| quote.contains('|') && text.contains(&plain)) else {
        assert!(!quote.contains('|'), "nobody declares {quote}");
        return declared.into();
    };
    let start = text.find(&plain).unwrap() + quote.find('|').unwrap();
    let line = text[..start].matches('\n').count() + 1;
    let column = start - text[..start].rfind('\n').map_or(0, |at| at + 1) + 1;
    let name: String = text[start..].chars().take_while(|each| each.is_alphanumeric() || *each == '_').collect();
    format!("{likely}{path}:{line}:{column} {name}")
}

#[test]
fn the_last_definition_of_a_macro_counts() {
    let main = "#include \"kit.h\"
#define ROW(a) (a)
int first = ROW(1);
#undef ROW
#define ROW(a) (a + 1)
int second = ROW(2), LIMIT = 3;
#if defined WIDE
#define SIZE 8
#elif defined(__GNUC__) && defined(TALL)
#define SIZE 7
#else
#define SIZE 4
int inside = SIZE;
#endif
int third = SIZE;
int fourth = TWICE(LIMIT) + TWICE;
";
    let kit = "#ifndef KIT_H\n#define KIT_H\n#define TWICE(a) (2 * (a))\nextern int TWICE;\n#endif\n";
    let files = [("kit.h", kit), ("main.c", main), ("other.c", "#define LIMIT 9\n#define ROW(a) 0\nint SIZE;\n")];
    check(&files, &[
        ("main.c", "first = |ROW(1)", "#define |ROW(a) (a)\n"),
        ("main.c", "second = |ROW(2)", "#define |ROW(a) (a + 1)"),
        ("main.c", "inside = |SIZE", "#define |SIZE 4"),
        // Each build has one of them, and the usual one has the last.
        ("main.c", "third = |SIZE", "#define |SIZE 4"),
        ("main.c", "|TWICE(LIMIT)", "#define |TWICE(a)"),
        // Without brackets it is the variable, and nobody here includes the other file.
        ("main.c", "+ |TWICE;", "extern int |TWICE"),
        ("main.c", "TWICE(|LIMIT)", ", |LIMIT = 3"),
        ("main.c", "#undef |ROW", "#define |ROW(a) (a)\n"),
    ]);
}

/// Definitions of which each build reads one are one macro. Two that a build can read one after the other are not.
#[test]
fn a_macro_can_have_a_definition_for_each_build() {
    let kit = "#ifdef KIT_T
#undef KIT_T
#endif
#if defined KIT_WIDE
#define KIT_T(by) L##by
#else
#define KIT_T(by) by
#endif
#if KIT_LARGE
#define KIT_SIZE 8
#elif KIT_SMALL
#define KIT_SIZE 2
#endif
#ifndef KIT_ROWS
#define KIT_ROWS 1
#endif
#ifndef KIT_ROWS
#define KIT_ROWS 2
#endif
#if KIT_LARGE
#define KIT_TWICE 8
#endif
#if KIT_SMALL
#define KIT_TWICE 2
#endif
#if KIT_LARGE
#define KIT_GONE 8
#else
#define KIT_GONE 2
#endif
int gone = KIT_GONE;
#undef KIT_GONE
#define KIT_GONE 3
#if defined(_WIN32) || __GNUC__ < 5
#define KIT_TOLD 1
#else
#define KIT_TOLD 2
#endif
";
    let main = "#include \"kit.h\"\nint use(void) { return KIT_T(1) + KIT_SIZE + KIT_ROWS + KIT_TWICE + KIT_GONE + KIT_TOLD; }\n";
    check(&[("kit.h", kit), ("main.c", main)], &[
        ("main.c", "+ |KIT_TOLD", "#define |KIT_TOLD 2"),
        ("main.c", "|KIT_T(1)", "KIT_T(by) L##by\n#else\n#define |KIT_T"),
        ("kit.h", "#ifdef |KIT_T", "KIT_T(by) L##by\n#else\n#define |KIT_T"),
        // No text says which of the two the usual build has.
        ("main.c", "+ |KIT_SIZE", "#define |KIT_SIZE 8"),
        ("main.c", "+ |KIT_ROWS", "#define |KIT_ROWS 1"),
        ("main.c", "+ |KIT_TWICE", "~#define |KIT_TWICE 8"),
        ("kit.h", "gone = |KIT_GONE", "#define |KIT_GONE 8"),
        ("main.c", "+ |KIT_GONE", "#define |KIT_GONE 3"),
    ]);
    // A reader learns where a setting or a header from outside can say that it is another one.
    let now = Fixture::new(&[("kit.h", kit), ("main.c", main)]).now();
    let file = super::super::support::file_id(&now, "main.c");
    let column = |name| main.lines().nth(1).unwrap().find(name).unwrap() as u32 + 1;
    let is_open = |name| crate::engine::answers::is_undecided(&now, file, 2, column(name));
    let asked = ["KIT_T", "KIT_SIZE", "KIT_ROWS", "KIT_GONE", "KIT_TOLD"];
    assert_eq!(asked.map(is_open), [true, true, false, false, false]);
}

#[test]
fn a_type_of_another_build_is_only_likely() {
    let kit = "#if defined WIDE\n#ifdef _WIN32\ntypedef WCHAR letter;\n#else\n#error no\n#endif\n#else\ntypedef char letter;\n#endif\n";
    let files = [("kit.h", kit), ("main.c", "#include \"kit.h\"\nletter first;\n")];
    check(&files, &[("main.c", "|letter first", "~typedef char |letter")]);
}

#[test]
fn text_that_macros_break_keeps_its_meaning() {
    let kit = "#define KIT_BEGIN namespace kit {
#define KIT_END }
#define KIT_API
#define KIT_CALL
#define KIT_OLD(why)
#define KIT_PLAIN(T) T
#define KIT_ENABLE_IF(...) int = 0
#define KIT_PRAGMA(x)
#define KIT_TRY
#define KIT_TEST(a, b) void a##b()
struct Lock { void take() KIT_OLD(size); };
";
    let main = "#include \"kit.h\"
KIT_BEGIN
KIT_PRAGMA(diagnostic ignored \"-Wall\")
template <typename T> struct is_box { };
template <typename T, KIT_ENABLE_IF(is_box<T>::value)> T first(T from) { return from; }
template <typename Item> class Shelf {
 public:
  typedef KIT_PLAIN(Item) Plain;
  KIT_API ~Shelf();
  KIT_OLD(\"since 3\") void put(Plain item) { last = item; }
  Plain last;
};
static void * KIT_CALL grow(int size) { return size ? 0 : 0; }
void apart(int size)
#define WIDE size
{
  int by = size;
}
void retry() {
  KIT_TRY { apart(size); }
}
struct Hooks { void *(KIT_CALL *hook)(int size); };
int size;
KIT_END

KIT_TEST(size, grow) { apart(size); }
KIT_PLAIN(int)
KIT_TEST2(size) { apart(size); }
";
    check(&[("kit.h", kit), ("main.cpp", main)], &[
        ("main.cpp", "|KIT_BEGIN", "#define |KIT_BEGIN"),
        ("main.cpp", "|KIT_PRAGMA(", "#define |KIT_PRAGMA"),
        // The parser fails on this one.
        ("main.cpp", "|KIT_ENABLE_IF(", "~#define |KIT_ENABLE_IF"),
        ("main.cpp", "IF(|is_box<T>", "struct |is_box"),
        ("main.cpp", "is_box<|T>::value", "template <typename |T, KIT"),
        ("main.cpp", "typedef |KIT_PLAIN(Item)", "#define |KIT_PLAIN"),
        ("main.cpp", "KIT_PLAIN(|Item)", "~template <typename |Item>"),
        ("main.cpp", "put(|Plain item)", "(Item) |Plain;"),
        ("main.cpp", "|last = item", "Plain |last;"),
        ("main.cpp", "last = |item", "Plain |item)"),
        ("main.cpp", "return |size ?", "grow(int |size)"),
        ("main.cpp", "by = |size;", "apart(int |size)"),
        ("main.cpp", "KIT_TRY { |apart(size)", "void |apart"),
        // It stands further down in the text.
        ("main.cpp", "apart(|size); }", "~int |size;\nKIT_END"),
        ("main.cpp", "(|KIT_CALL *hook", "#define |KIT_CALL"),
        ("main.cpp", "|KIT_TEST(size, grow)", "#define |KIT_TEST"),
        ("main.cpp", "|KIT_END\n\nKIT_TEST", "#define |KIT_END"),
        ("main.cpp", "|hook)(int", "KIT_CALL *|hook)"),
    ]);
}

#[test]
fn names_in_a_function_are_those_around_the_place() {
    let main = "struct Box { int size; Box(int first, int second); };
enum class Kind { size, row };
int size(int by), row = 3, by;
#ifdef WIDE
int inside(int by) {
  int size = by;
  return size;
}
#endif
int main(int count, char **args) {
  using Near = Kind;
  Near kind = Near::row;
  Box box(count, row);
  Box other(static_cast<int>(row * 2), count);
#ifdef TALL
  int size = 1;
  int tall = size;
#else
  long size = 2;
  int low = size;
#endif
  for (int row = 0; row < count; ++row) {
    int count = count + row;
    count++;
  }
  auto add = [&box, sum = row](int by) { return by + sum + box.size; };
  iterate(row) { by = 1; }
  return size + row;
}
int late() { return size(by); }
class Map {
  bool file(int by) {
#if defined(WIDE) && WIDE > 0
    char *file = read();
    if (file == 0) return false;
#endif
    return by;
  }
  static int open;
};
int Map::open = 3;
template <typename T> class Buffer { public: T first; Buffer(); };
template <typename T, int N> class Traits { T each[N]; };
template <typename Out, int N, typename Base = Traits<Out, N>> class Shelf : public Base, public Buffer<Out> {
  Out last[N];
};
using Bytes = Buffer<char>;
using Letter = unsigned char;
void fill() {
  auto bytes = Bytes(); auto letter = Letter(2);
  int wide = Box(1, 2).size;
  Map::open = 1;
}
";
    check(&[("main.cpp", main)], &[
        ("main.cpp", "return |size;", "int |size = by"),
        ("main.cpp", "= |Near::row", "using |Near"),
        ("main.cpp", "Near::|row", "size, |row }"),
        ("main.cpp", "box(|count, row)", "main(int |count"),
        ("main.cpp", "box(count, |row)", "|row = 3"),
        ("main.cpp", "<int>(|row * 2)", "|row = 3"),
        ("main.cpp", "tall = |size", "int |size = 1"),
        ("main.cpp", "low = |size", "long |size = 2"),
        ("main.cpp", "return |size + row", "~long |size = 2"),
        ("main.cpp", "; |row < count", "int |row = 0"),
        ("main.cpp", "count = |count + row", "int |count = count"),
        ("main.cpp", "    |count++", "int |count = count"),
        ("main.cpp", "return |by + sum", "](int |by)"),
        ("main.cpp", "by + |sum", "|sum = row"),
        ("main.cpp", "box.|size", "struct Box { int |size"),
        ("main.cpp", "iterate(|row)", "|row = 3"),
        ("main.cpp", "size + |row;", "|row = 3"),
        ("main.cpp", "return |size(by)", "int |size(int by)"),
        ("main.cpp", "size(|by); }", "row = 3, |by;"),
        ("main.cpp", "(|file == 0)", "char *|file"),
        ("main.cpp", "public |Buffer<Out>", "class |Buffer"),
        ("main.cpp", "Buffer<|Out> {", "typename |Out"),
        ("main.cpp", "last[|N]", "Out, int |N"),
        ("main.cpp", "= |Box(1", "struct |Box { int size"),
        ("main.cpp", "Box(1, 2).|size", "struct Box { int |size"),
        ("main.cpp", "|Bytes();", "~using |Bytes"),
        ("main.cpp", "|Letter(2)", "using |Letter"),
        ("main.cpp", "Map::|open = 1", "Map::|open = 3"),
    ]);
}

#[test]
fn a_name_means_what_the_file_includes() {
    let files = [
        ("kit/base.h", "#pragma once\nnamespace kit { namespace inner { struct Row { int by; }; extern int count; } }\n#include \"kit/box.h\"\n"),
        ("kit/box.h", "#pragma once
#include \"base.h\"
#include <vector>
namespace kit {
#ifdef _WIN32
namespace inner { typedef int only; }
#endif
namespace inner { int size(Row row); }
struct Box { static int most; int fill(int by); template <typename T> T as(); };
template <typename T> struct Shelf { T all; };
template <> struct Shelf<int> { int one; Shelf(const Shelf &other); };
}
"),
        ("src/box.cpp", "#include \"kit/box.h\"
#include <missing.h>
static const int LIMIT = 3;
int kit::inner::count = LIMIT;
namespace kit {
int Box::most;
int Box::fill(int by) { return by + most + kit::inner::size({by}); }
int inner::size(Row row) { return row.by; }
}
using namespace kit;
Shelf<char> letters;
Shelf<int> numbers;
int also = other::size(gone);
"),
        ("src/other.cpp", "const int LIMIT = 4; int gone; namespace kit { struct Box { }; }\nint size() { return LIMIT; }\n"),
        ("src/use.cpp", "#include \"kit/box.h\"\nint size();\nint now(kit::Box &box) { return box.fill(size()) + kit::inner::count + LIMIT; }\n"),
    ];
    check(&files, &[
        ("src/box.cpp", "count = |LIMIT", "static const int |LIMIT"),
        ("src/box.cpp", "kit::|inner::count", "namespace kit { namespace |inner"),
        ("src/box.cpp", "int |Box::most", "struct |Box { static"),
        ("src/box.cpp", "+ |most +", "int Box::|most;"),
        ("src/box.cpp", "inner::|size({", "int inner::|size("),
        ("src/box.cpp", "size(|Row row)", "{ struct |Row"),
        ("src/box.cpp", "row.|by; }", "Row { int |by;"),
        ("src/box.cpp", "|Shelf<char>", "~struct |Shelf { T"),
        ("src/box.cpp", "|Shelf<int> numbers", "~struct |Shelf { T"),
        ("src/box.cpp", "size(|gone)", "External"),
        ("kit/box.h", "const |Shelf &other", "struct |Shelf<int>"),
        ("kit/box.h", "size(|Row row)", "struct |Row"),
        // The declaration here, because `kit::inner::size` is another one and nobody includes the body.
        ("src/use.cpp", "fill(|size())", "int |size();"),
        ("src/use.cpp", "box.|fill", "int Box::|fill"),
        ("src/use.cpp", "inner::|count", "extern int |count"),
        ("src/use.cpp", "+ |LIMIT;", "External"),
    ]);
}

#[test]
fn another_name_of_a_namespace_leads_into_it() {
    let math = "namespace target { namespace deep { struct Row { int by; }; } int add(int a, int b); }\nnamespace dm { int add(int a, int b); }\n";
    let main = "#include \"math.hpp\"
namespace tm = target;
namespace client {
  namespace dm = target;
  int inner() { return dm::add(1, 2) + tm::add(3, 4); }
}
int outer() {
  namespace td = target::deep;
  Row factory();
  td::Row row = factory();
  if (row.by) goto done;
  using namespace tm;
  add(5, 6);
done: return dm::add(7, 8);
}
";
    check(&[("math.hpp", math), ("main.cpp", main)], &[
        ("main.cpp", "return |dm::add(1", "namespace |dm = target"),
        ("main.cpp", "dm::|add(1", "} int |add(int a"),
        ("main.cpp", "tm::|add(3", "} int |add(int a"),
        ("main.cpp", "td::|Row row", "struct |Row"),
        ("main.cpp", "row.|by", "int |by;"),
        ("main.cpp", "= |factory()", "Row |factory()"),
        ("main.cpp", "goto |done", "|done: return"),
        ("main.cpp", "  |add(5", "} int |add(int a"),
        ("main.cpp", "dm::|add(7", "namespace dm { int |add"),
        ("main.cpp", "return |dm::add(7", "namespace |dm { int add"),
    ]);
}

#[test]
fn a_name_that_only_comes_later_is_likely() {
    let main = "#include \"gone.h\"\nint first() { return size() + first(); }\nint size() { return 1; }\nint last() { return size(); }\n";
    check(&[("main.cpp", main)], &[
        ("main.cpp", "return |size() +", "~int |size() { return 1"),
        ("main.cpp", "+ |first()", "int |first()"),
        ("main.cpp", "return |size(); }", "int |size() { return 1"),
    ]);
}

#[test]
fn a_macro_counts_from_the_include_on_that_brings_it() {
    let main = "int SIZE = 0;\n#include \"kit.h\"\nint first = SIZE;\n";
    check(&[("kit.h", "#define SIZE 3\n"), ("main.cpp", main)], &[
        ("main.cpp", "int |SIZE", "int |SIZE"),
        ("main.cpp", "first = |SIZE", "#define |SIZE"),
    ]);
}

#[test]
fn a_macro_ends_where_the_text_takes_it_back() {
    let kit = "#define ROW int
#define SIZE 4
#define TALL 5
ROW first();
#undef ROW
#if defined(WIDE)
#undef TALL
#endif
";
    let main = "#include \"kit.h\"
struct ROW {};
ROW second(int by = SIZE + TALL);
#define EACH(name) int name;
EACH(one)
#undef EACH
int EACH(int);
int two = EACH(2);
";
    check(&[("kit.h", kit), ("main.cpp", main)], &[
        ("kit.h", "|ROW first", "#define |ROW int"),
        ("kit.h", "#undef |ROW", "#define |ROW int"),
        ("main.cpp", "|ROW second", "struct |ROW"),
        ("main.cpp", "|SIZE + ", "#define |SIZE 4"),
        ("main.cpp", "|TALL)", "#define |TALL 5"),
        ("main.cpp", "|EACH(one)", "#define |EACH(name)"),
        ("main.cpp", "|EACH(2)", "int |EACH(int)"),
    ]);
}

#[test]
fn a_name_that_nobody_has_read_counts_where_it_is_seen() {
    let odd = "auto first = \"1\"size;\n";
    let main = "#include \"kit.h\"\nint second = size;\n";
    let kit = "extern int size;\n";
    let expected = |quote| [("main.cpp", "= |size", quote)];
    check(&[("kit.h", kit), ("odd.cpp", odd), ("main.cpp", main)], &expected("int |size"));
    let main = main.replace("kit.h\"", "kit.h\"\n#include \"odd.cpp\"");
    check(&[("kit.h", kit), ("odd.cpp", odd), ("main.cpp", &main)], &expected("~int |size"));
}

#[test]
fn an_opened_namespace_counts_where_it_is_opened() {
    let kit = "namespace kit { struct Node { int by(); int size; }; int add(int a, int b) { return a; } }
namespace other { struct Node { int by(); int size; }; int add(int a, int b) { return b; } }
";
    let main = "#include \"kit.h\"
#define API
class API Tag {};
Tag* tag();
namespace app {
  using namespace kit;
  int inside(Node* node) { return add(1, 2) + node->size; }
}
namespace app {
  namespace nested { int deeper() { return add(5, 6); } }
}
namespace client { using namespace other; Node* local; int own() { return local->by(); } }
namespace deep { namespace kit { int add(int a, int b) { return 0; } } using namespace kit; int own() { return add(3, 4); } }
namespace taken { using other::add; using kit::Node; int mine(Node& node) { return node.by() + add(7, 8); } }
int beyond() { return taken::add(9, 9); }
using namespace kit;
int late() { return add(11, 1); }
int pointer(int*);
int pointer(int* value) { return 1; }
int use_pointer() { return pointer(nullptr); }
template <class T, int T::* Member> struct Carrier { int get(T& value) { return value.*Member; } };
";
    check(&[("kit.h", kit), ("main.cpp", main)], &[
        ("main.cpp", "|Tag* tag", "class API |Tag"),
        ("main.cpp", "|API Tag", "#define |API"),
        ("main.cpp", "inside(|Node", "kit { struct |Node"),
        ("main.cpp", "|add(1", "int |add(int a, int b) { return a"),
        ("main.cpp", "node->|size", "kit { struct Node { int by(); int |size"),
        ("main.cpp", "|add(3", "deep { namespace kit { int |add"),
        ("main.cpp", "|add(5", "int |add(int a, int b) { return a"),
        ("main.cpp", "|Node* local", "other { struct |Node"),
        ("main.cpp", "local->|by", "other { struct Node { int |by"),
        ("main.cpp", "node.|by", "kit { struct Node { int |by"),
        ("main.cpp", "|add(7", "int |add(int a, int b) { return b"),
        ("main.cpp", "taken::|add(9", "int |add(int a, int b) { return b"),
        ("main.cpp", "|add(11", "int |add(int a, int b) { return a"),
        ("main.cpp", "|pointer(nullptr", "int |pointer(int* value"),
        ("main.cpp", "value.*|Member", "int T::* |Member"),
    ]);
}

#[test]
fn a_macro_in_a_place_that_only_the_mender_could_read_is_never_something_else() {
    let kit = "#define KIT_LAST
#define KIT_LOCKS(x)
#define KIT_IF(...) int = 0
#define KIT_PLAIN(T) T
template <class T> struct is_box { };
";
    let main = "#include \"kit.h\"
struct Lock {
  void take(int by KIT_LAST) { by = size; }
  void hold() KIT_LOCKS(mutex) { size = 1; }
  void keep() KIT_LAST;
  int size;
} KIT_LAST;
template <class Item, KIT_IF(is_box<Item>::value)> void put(Item item) { item = item; }
template <class Row> struct Table { typedef KIT_PLAIN(Row) Whole; Whole whole; Row row; };
template <class Page> class Book : public is_box<Page> {
 public:
  typedef KIT_PLAIN(Page) Bound;
  typedef is_box<Bound> View;
  Bound bound; Page page;
};
";
    let project = [("kit.h", kit), ("main.cpp", main)];
    let now = Fixture::new(&project).now();
    let allowed = [
        ("by |KIT_LAST)", "#define |KIT_LAST"),
        ("|KIT_LOCKS(mutex)", "#define |KIT_LOCKS"),
        ("keep() |KIT_LAST", "#define |KIT_LAST"),
        ("} |KIT_LAST;", "#define |KIT_LAST"),
        ("|KIT_IF(is_box", "#define |KIT_IF"),
        ("KIT_IF(|is_box", "struct |is_box"),
        ("is_box<|Item>", "template <class |Item"),
        ("put(|Item item)", "template <class |Item"),
        ("|KIT_PLAIN(Row)", "#define |KIT_PLAIN"),
        ("KIT_PLAIN(|Row)", "template <class |Row"),
        ("|Whole whole", "KIT_PLAIN(Row) |Whole"),
        ("|Row row;", "template <class |Row"),
        ("by = |size;", "int |size;"),
        ("KIT_PLAIN(|Page)", "template <class |Page"),
        ("is_box<|Bound>", "KIT_PLAIN(Page) |Bound"),
        ("|Bound bound", "KIT_PLAIN(Page) |Bound"),
        ("|Page page;", "template <class |Page"),
    ];
    let wrong = allowed.iter().filter_map(|(quote, declared)| {
        let (found, wanted) = (meant(&now, &project, "main.cpp", quote), shown(&project, declared));
        let is_fair = found == wanted || found == format!("~{wanted}") || found == "open";
        (!is_fair).then(|| format!("{quote} is {found}, not {wanted}"))
    });
    assert_eq!(wrong.collect::<Vec<_>>(), [""; 0]);
}

#[test]
fn a_macro_beside_a_head_or_a_name_takes_the_place_of_neither() {
    let kit = "#define KIT_LOCKS(what)
#define KIT_UNUSED
#define KIT_BIND(what, type) what<type>
struct Mutex { int by; };
template <class T> struct Shelf { int size; };
struct Box {
  void grow(int by)
      KIT_LOCKS(mutex_) {
    size_ = by;
  }
  void lock(int wide) const;
  int put(const int* row KIT_UNUSED, int at KIT_UNUSED) { return *row + at; }
  Mutex mutex_;
  int size_;
};
class KIT_UNUSED Kept {
 public:
  static int first(int by)
      KIT_LOCKS(mutex_);
  int size_;
};
template <class Base> struct Made : Base { Made(int by) : Base(by) {} };
#define KIT_TEST_F(fixture, name) void name()
struct Fixture { int held; };
";
    let main = "#include \"kit.h\"
int by, wide, row, at;
void Box::lock(int wide) const
    KIT_LOCKS(mutex_) {
  use(wide, size_);
}
struct Wide : Shelf<int> {
  typedef typename KIT_BIND(Shelf, int) Bound;
  using Shelf<int>::size;
};
int after(int by) { return by + 1; }
KIT_TEST_F(Fixture, grows) { held = 2; }
int kept(Kept* kept) { return Kept::first(3) + kept->size_; }
";
    check(&[("kit.h", kit), ("main.cpp", main)], &[
        ("main.cpp", "{ |held = 2", "~Fixture { int |held"),
        ("main.cpp", "KIT_TEST_F(|Fixture", "~struct |Fixture"),
        ("main.cpp", "|Kept::first", "class KIT_UNUSED |Kept"),
        ("main.cpp", "Kept::|first(3)", "static int |first"),
        ("main.cpp", "kept->|size_", "      KIT_LOCKS(mutex_);\n  int |size_"),
        ("kit.h", ": |Base(by)", "template <class |Base>"),
        ("kit.h", "size_ = |by;", "void grow(int |by)"),
        ("kit.h", "|KIT_LOCKS(mutex_) {", "#define |KIT_LOCKS"),
        ("kit.h", "KIT_LOCKS(|mutex_) {", "Mutex |mutex_;"),
        ("kit.h", "return *|row", "const int* |row KIT_UNUSED"),
        ("kit.h", "*row + |at", "int |at KIT_UNUSED"),
        ("kit.h", "row |KIT_UNUSED", "#define |KIT_UNUSED"),
        ("main.cpp", "use(|wide", "Box::lock(int |wide)"),
        ("main.cpp", "wide, |size_)", "int |size_;"),
        ("main.cpp", "KIT_LOCKS(|mutex_)", "Mutex |mutex_;"),
        ("main.cpp", "|KIT_BIND(Shelf", "#define |KIT_BIND"),
        ("main.cpp", "Shelf<int>::|size", "~int |size; };\nstruct Box"),
        ("main.cpp", "return |by + 1", "after(int |by)"),
    ]);
}

#[test]
fn text_that_has_lost_its_class_is_only_likely() {
    // With too many braces before it, the class ends early for the parser.
    let kit = "class Box { int by;
};
  Box() : size_(0) {}
  void open(const char* path) {}
  int size_;
};
";
    let main = "#include \"kit.h\"\nvoid run() { open(\"path\"); }\n";
    check(&[("kit.h", kit), ("main.cpp", main)], &[("main.cpp", "|open(\"path\")", "~  void |open(const char*")]);
}

#[test]
fn an_import_brings_what_its_module_exports() {
    let core = "export module kit.core;\nexport int size() { return wide(); }\nint wide();\nexport namespace kit { struct Row { int by; }; }\nexport { int late; }\n";
    let own = "module kit.core;\nint wide() { return late; }\n";
    let main = "import kit.core;\nimport twice;\nint use(kit::Row row) { return size() + row.by + wide() + late + both(); }\n";
    let [one, two] = ["export module twice;\nexport int both();\n", "export module twice;\nexport int both() { return 2; }\n"];
    let files = [("core.cppm", core), ("core.cpp", own), ("main.cpp", main), ("one.cppm", one), ("two.cppm", two), ("other.cpp", "int size();\n")];
    check(&files, &[
        ("main.cpp", "return |size()", "int |size() {"),
        ("main.cpp", "kit::|Row", "struct |Row"),
        ("main.cpp", "row.|by", "int |by"),
        ("main.cpp", "+ |late", "int |late"),

        ("core.cpp", "return |late", "int |late"),
        ("core.cpp", "int |wide", "int |wide() { return late"),
    ]);
    let now = Fixture::new(&files).now();
    assert_eq!(ask(&now, "main.cpp", main, "|wide()"), ["External"]);
}

#[test]
fn a_macro_in_a_class_can_declare_what_it_is_given() {
    let kit = "#define KIT_VALUE(name) int name
#define KIT_FIXED(name) name(const name&) = delete
extern KIT_VALUE(size);
class Box { public: KIT_VALUE(size); int fill() const; Box(); KIT_FIXED(Box); };
class Lid { KIT_VALUE(wide); int fill() const; int wide; };
";
    let main = "#include \"kit.h\"\nint Box::fill() const { return size; }\nint use(Box& box) { return box.size + size; }\nBox* made = new Box();\nint Lid::fill() const { return wide; }\n";
    check(&[("kit.h", kit), ("main.cpp", main)], &[
        ("main.cpp", "{ return |size; }", "~KIT_VALUE(|size); int fill"),
        ("main.cpp", "box.|size", "~KIT_VALUE(|size); int fill"),
        ("main.cpp", "+ |size", "extern KIT_VALUE(|size)"),
        ("main.cpp", "new |Box()", "class |Box"),
        ("main.cpp", "return |wide", "const; int |wide"),
    ]);
}

#[test]
fn a_class_with_a_body_for_each_build_is_one_class() {
    let kit = "#ifdef KIT_SMALL
class Core { public: int size; int by() { return size; } };
#else
class Core { public: int size; int wide; int by() { return size + 1; } };
#endif
class Box : public Core { public: int fill(); };
";
    let main = "#include \"kit.h\"\nint wide;\nint Box::fill() { return wide + size; }\nint use(Box box, Core core) { return box.wide + core.by(); }\n";
    check(&[("kit.h", kit), ("main.cpp", main)], &[
        ("kit.h", "by() { return |size; }", "class Core { public: int |size; int by() { return size; }"),
        ("kit.h", "by() { return |size + 1", "class Core { public: int |size; int wide"),
        ("main.cpp", "return |wide + size", "~int |wide; int by"),
        ("main.cpp", "box.|wide", "int |wide; int by"),
        ("main.cpp", "core.|by()", "~int |by() { return size + 1"),
    ]);
}

#[test]
fn a_call_finds_the_functions_beside_its_arguments() {
    let kit = "namespace kit { struct Row { int by; }; int size(Row row) { return row.by; } template <class T> struct Box { T held; }; }
namespace odd { int size(kit::Row row) { return 9; } struct Cell {}; int wide(kit::Box<Cell> box); }
int size(int by) { return by; }
struct Line : kit::Row {};
";
    let main = "#include \"kit.h\"
int one(kit::Row row) { return size(row) + size(1); }
int two(Line line, kit::Box<odd::Cell> box) { return size(line) + wide(box); }
int three(kit::Row row) { auto size = [](kit::Row) { return 1; }; return size(row); }
";
    check(&[("kit.h", kit), ("main.cpp", main)], &[
        ("main.cpp", "return |size(row) +", "|size(Row row)"),
        ("main.cpp", "|size(1)", "|size(int by)"),
        ("main.cpp", "|size(line)", "|size(Row row)"),
        ("main.cpp", "|wide(box)", "|wide(kit::Box"),
        ("main.cpp", "return |size(row); }", "auto |size"),
    ]);
}

#[test]
fn a_using_counts_from_its_line_on_and_beside_what_is_there() {
    let main = "int size(long by);
namespace kit { int size(int by); enum class Kind { A, B }; }
int before() { return size(1); }
using kit::size;
int behind() { return size(2) + size(3L); }
namespace app { int wide(); namespace odd { int wide(); } int use() { using namespace odd; return wide(); } }
namespace two { int high(); }
namespace app { int high(); int call() { using namespace two; return high(); } }
struct Base { int fill(int by); };
struct Box : Base { using Base::fill; int fill(const char *text); };
int boxes(Box box) { using enum kit::Kind; return box.fill(1) + box.fill(\"\") + int(B); }
template <class T> struct Shelf : Base2<T> {};
template <class T> struct Rack { int size2(); };
int size2();
template <class T> struct Room : Rack<T> { int use() { return size2(); } };
";
    check(&[("main.cpp", main)], &[
        ("main.cpp", "|size(1)", "|size(long"),
        ("main.cpp", "|size(2)", "|size(int by); enum"),
        ("main.cpp", "|size(3L)", "int |size(long by);"),
        ("main.cpp", "return |high()", "namespace app { int |high()"),
        ("main.cpp", "|fill(1)", "struct Base { int |fill(int"),
        ("main.cpp", "|fill(\"\")", "|fill(const"),
        ("main.cpp", "int(|B)", "{ A, |B }"),
        ("main.cpp", "return |size2()", "\nint |size2()"),
    ]);
}

#[test]
fn a_struct_in_a_function_counts_from_its_name_on() {
    let main = "struct row { int size; };
typedef struct node node;
struct node { node *next; };
int use(int count, int by) {
  struct row first;
  struct row { int by; };
  struct row second;
  count * by;
  return first.size + second.by + (use)(1, 2);
}
";
    check(&[("main.c", main)], &[
        ("main.c", "struct |row first", "struct |row { int size"),
        ("main.c", "struct |row second", "struct |row { int by"),
        ("main.c", "first.|size", "int |size"),
        ("main.c", "second.|by", "{ int |by"),
        ("main.c", "{ |node *next", "struct node |node;"),
        ("main.c", "* |by;", "int |by) {"),
        ("main.c", "(|use)(1", "int |use(int count"),
    ]);
}

#[test]
fn a_friend_is_found_by_an_object_of_its_class() {
    let main = "struct Row { friend int size(const Row &row) { return 0; } friend int wide(Row row); };
int one(Row row) { return size(row) + wide(row); }
struct Base { int fill(int by); int fill(const char *text); };
struct Box : Base { using Base::fill; int fill(int by); };
int two(Box box) { return box.fill(1) + box.fill(\"\"); }
template <class T> int high(T by) { return 1; }
template <> int high<int>(int by) { return 0; }
int three() { return high(1); }
";
    check(&[("main.cpp", main)], &[
        ("main.cpp", "return |size(row)", "friend int |size"),
        ("main.cpp", "|wide(row);", "|wide(Row"),
        ("main.cpp", "|fill(1)", "using Base::fill; int |fill"),
        ("main.cpp", "|fill(\"\")", "|fill(const"),
        ("main.cpp", "|high(1)", "int |high<int>"),
    ]);
}

#[test]
fn a_block_only_says_that_something_is_there() {
    let kit = "int size(int by);\nint size(long by);\nextern int limit;\n";
    let body = "#include \"kit.hpp\"\nint size(int by) { return by; }\nint limit = 4;\n";
    let main = "#include \"kit.hpp\"
int first() { int size(int); extern int limit; return size(1) + limit; }
int second() { return size(2L) + limit; }
int third(int lone) { { int lone(int); } return lone; }
int fourth() { int alone(int); return alone(4); }
int fifth() { { int alone(int); } return size(5); }
int sixth() { int size(long); return size(6); }
";
    check(&[("kit.hpp", kit), ("kit.cpp", body), ("main.cpp", main)], &[
        ("main.cpp", "|size(1)", "int |size(int by) {"),
        ("main.cpp", "{ int |size(int);", "{ int |size(int);"),
        ("main.cpp", "|limit; return", "extern int |limit; return"),
        ("main.cpp", "+ |limit; }\nint second", "extern int |limit;"),
        ("main.cpp", "|size(2L)", "int |size(long by);"),
        ("main.cpp", "return |lone;", "int |lone)"),
        ("main.cpp", "|alone(4)", "{ int |alone(int); return"),
        ("main.cpp", "|size(5)", "int |size(int by) {"),
        ("main.cpp", "|size(6)", "int |size(long by);"),
    ]);
}

#[test]
fn a_header_of_the_language_is_none_of_the_project() {
    let math = "double sqrt(double by);\n";
    let main = "#include <math.h>\n#include <kit.h>\ndouble first() { return sqrt(1) + size(); }\n";
    let near = "#include \"math.h\"\ndouble second() { return sqrt(2); }\n";
    check(&[("math.h", math), ("kit.h", "int size(void);\n"), ("main.c", main), ("near.c", near)], &[
        ("main.c", "|sqrt(1)", "~double |sqrt"),
        ("main.c", "|size()", "~int |size"),
        ("near.c", "|sqrt(2)", "double |sqrt"),
    ]);
}

#[test]
fn a_module_that_two_files_declare_proves_nothing() {
    let [one, two] = [1, 2].map(|by| format!("export module twice;\nexport int both() {{ return {by}; }}\n"));
    let other = "export module other;\nexport int lone() { return 3; }\n";
    let main = "import twice;\nint use() { return both() + lone(); }\n";
    let whole = "export module kit;\nexport import :a;\nexport import :b;\n";
    let [a, b] = ["a", "b"].map(|part| format!("export module kit:{part};\nexport int part() {{ return 1; }}\nexport int {part}() {{ return 1; }}\n"));
    let user = "import kit;\nint user() { return part() + a(); }\n";
    let files = [("one.cppm", &*one), ("two.cppm", &*two), ("other.cppm", other), ("main.cpp", main), ("kit.cppm", whole), ("a.cppm", &*a), ("b.cppm", &*b), ("user.cpp", user)];
    let now = Fixture::new(&files).now();
    assert_eq!(ask(&now, "main.cpp", main, "|both()"), ["Unresolved(MissingModule)"]);
    assert_eq!(ask(&now, "main.cpp", main, "|lone()"), ["External"]);
    let part = ask(&now, "user.cpp", user, "|part()");
    assert!(part[0].starts_with("one of"), "{part:?}");
    assert_eq!(ask(&now, "user.cpp", user, "|a()"), ["a.cppm:3:12 a"]);
}

#[test]
fn old_and_odd_forms_of_c_mean_what_they_say() {
    let kit = "int a(void);\nint b(void);\nenum { Width = 2 };\nstruct item { int by; };\n#define DECLARE(name) name\n";
    let main = "#include \"kit.h\"
int old(a, b) int a; long b; { return a + b; }
int first(void) { struct Bits { unsigned : Width; }; return 0; }
int second(void) { int DECLARE(own); return 0; }
int third(void) { int item = 1; struct item made = { item }; return made.by; }
";
    for main_path in ["main.c", "main.cpp"] {
        let files = [("kit.h", kit), (main_path, main)];
        check(&files, &[
            (main_path, "unsigned : |Width", "enum { |Width"),
            (main_path, "int |DECLARE(own)", "kit.h:5:9 DECLARE and one of kit.h:5:9 DECLARE"),
            (main_path, "struct |item made", "struct |item"),
            (main_path, "{ |item }", "int |item = 1"),
        ]);
    }
    check(&[("kit.h", kit), ("main.c", main)], &[
        ("main.c", "old(|a", ") int |a; long"),
        ("main.c", "old(a, |b", "long |b; {"),
        ("main.c", "return |a + b", ") int |a; long"),
    ]);
}

#[test]
fn parameters_that_a_caller_cannot_tell_apart_are_one() {
    let main = "int relay(void run(int));
int relay(void (*run)(int)) { return 1; }
int hold(int *const by);
int hold(int *by) { return 1; }
int empty(int run(void));
int empty(int (*run)()) { return 1; }
int use() { return relay(nullptr) + hold(nullptr) + empty(nullptr); }
struct Parent { Parent(); };
using Base = Parent;
struct Row : Base { int by; Row() : Base{}, by(1) {} };
";
    check(&[("main.cpp", main)], &[
        ("main.cpp", "|relay(nullptr)", "int |relay(void (*"),
        ("main.cpp", "|hold(nullptr)", "int |hold(int *by) {"),
        ("main.cpp", "|empty(nullptr)", "int |empty(int (*"),
        ("main.cpp", ": |Base{}", "using |Base"),
        ("main.cpp", ", |by(1)", "int |by; Row"),
    ]);
}

#[test]
fn a_tag_is_no_value() {
    let kit = "struct row { int size; };\n";
    let main = "#include \"kit.h\"
int one(void) { int row = 1; struct row *by = 0; return by != 0 && row; }
int two(void) { int lone = 1; struct lone *by = 0; return by != 0 && lone; }
int three(void) { int own = 1; struct own; struct own *by = 0; return by != 0 && own; }
int four(void) { struct row { int wide; }; struct row it = { 1 }; return it.wide; }
";
    check(&[("kit.h", kit), ("main.c", main)], &[
        ("main.c", "1; struct |row", "struct |row"),
        ("main.c", "0 && |row;", "int |row"),
        ("main.c", "1; struct |lone", "External"),
        ("main.c", "0 && |lone", "int |lone"),
        ("main.c", "; struct |own *by", "1; struct |own"),
        ("main.c", "}; struct |row it", "{ struct |row"),
        ("main.c", "it.|wide", "int |wide"),
    ]);
}

#[test]
fn a_text_can_end_with_a_macro() {
    let kit = "#define KIT_BEGIN namespace kit {\n#define KIT_END }\n#define KIT_NOEXCEPT noexcept\n";
    let main = "#include \"kit.h\"\nKIT_BEGIN\nstruct Row { Row(Row&& by) KIT_NOEXCEPT : size(by.size) {} int size; };\nRow first;\nKIT_END";
    check(&[("kit.h", kit), ("main.cpp", main)], &[("main.cpp", "|Row first", "struct |Row")]);
}

#[test]
fn rare_places_of_names() {
    let main = "#define KIT_ON 1
constexpr int bits() { return 2; }
struct Base { Base(int) {} int by; };
struct Row : Base { using Base::Base; unsigned : /* rest */ bits(); };
template <class T> concept Sized = requires(T one) { one.size(); };
#if KIT_ODD
namespace old { int size(); }
#else
namespace old { int width(); }
#endif
int use() { using namespace old; return 0; }
";
    check(&[("main.cpp", main)], &[
        ("main.cpp", "*/ |bits()", "int |bits"),
        ("main.cpp", "{ |one.size", "T |one"),
        // The class has no constructor for it in every build, and a part of the namespace is there in each.
        ("main.cpp", "Base::|Base;", "~struct |Base"),
        ("main.cpp", "namespace |old; return", "~namespace |old { int size"),
    ]);
}

#[test]
fn a_body_behind_an_opened_namespace_knows_its_parameters() {
    let kit = "namespace kit { struct Box { int fill(int by); }; }\n";
    let main = "#include \"kit.hpp\"\nusing namespace kit;\nint Box::fill(int by) { return by; }\n";
    check(&[("kit.hpp", kit), ("kit.cpp", main)], &[("kit.cpp", "return |by", "int |by) {")]);
}

#[test]
fn a_field_can_have_the_name_of_its_struct() {
    let main = "#include <stddef.h>
typedef struct status { int status; struct inner { int size; } rows[2]; } status;
int use(void) { struct status item = { .status = 7 }; status *by = &item; return item.status + by->status; }
int places(void) { return offsetof(struct status, status) + offsetof(status, rows[1].size) + offsetof(struct status, rows.size); }
";
    let field = "int |status; struct";
    for path in ["main.c", "main.cpp"] {
        check(&[(path, main)], &[
            (path, "{ .|status", field),
            (path, "item.|status", field),
            (path, "by->|status", field),
            (path, "struct |status item", "struct |status {"),
            (path, "status, |status)", field),
            (path, "[1].|size", "int |size"),
            (path, "offsetof(status, |rows", "} |rows"),
            (path, "rows.|size", "int |size"),
        ]);
    }
}

#[test]
fn a_macro_can_make_the_names_of_an_enum() {
    let main = "#define ALL(each) each(FIRST, 1) each(SECOND, 2)
#define ENTRY(name, value) name = value,
enum all { ALL(ENTRY) };
enum more { ZERO, ALL(ENTRY) LAST, NEXT };
int use(void) { return LAST + NEXT; }
";
    for path in ["main.c", "main.cpp"] {
        check(&[(path, main)], &[
            (path, "all { |ALL", "#define |ALL"),
            (path, "ZERO, |ALL", "#define |ALL"),
            (path, "return |LAST", ") |LAST"),
            (path, "+ |NEXT", ", |NEXT }"),
        ]);
    }
}

#[test]
fn a_label_that_a_block_has_for_itself_is_open() {
    let main = "int use(int by) {
  { __label__ done; if (by) goto done; by = 1; done: by += 2; }
  { __label__ done; goto done; done: return by; }
}
";
    let now = Fixture::new(&[("main.c", main)]).now();
    assert_eq!(ask(&now, "main.c", main, "; goto |done"), ["Unresolved(Unsupported)"]);
}

#[test]
fn an_arm_that_the_use_needs_as_well_is_no_doubt() {
    let main = "#ifdef KIT_WIDE
static int wide(void) { return 1; }
#endif
#if 1
static int fixed(void) { return 1; }
#else
static int never(void) { return 1; }
#endif
#ifdef KIT_TALL
static int tall(void) { return 1; }
#endif
int use(void) {
#ifdef KIT_WIDE
  return wide() + tall();
#endif
  return fixed() + never();
}
";
    check(&[("main.c", main)], &[
        ("main.c", "|wide() +", "int |wide"),
        ("main.c", "|tall();", "~int |tall"),
        ("main.c", "|fixed() +", "int |fixed"),
        ("main.c", "|never();", "~int |never"),
    ]);
    // Whatever a loose sign holds begins at the sign.
    let lost = "int first(int by);\nint second() { return first(1) + inner(2); }\nnamespace kit { class Box {\nint inner(int by) { return by; }\nint first(int by) { return by; }\n";
    check(&[("lost.cpp", lost)], &[("lost.cpp", "|first(1)", "int |first(int by) {"), ("lost.cpp", "|inner(2)", "~int |inner")]);
}

#[test]
fn a_comment_before_a_declaration_documents_it() {
    let main = "// one
int one(int by);
/* two */
int *two() { return 0; }
/// Box
template <class T> class Box {
  // run
  int run();
  int size; // behind size
  int bare;
};
// outside
int Box<int>::run() { return 1; }
// LIMIT
#define LIMIT 3
// Near
typedef struct Near Near;
";
    let now = Fixture::new(&[("main.cpp", main)]).now();
    let facts = now.facts(now.listed()[0]).unwrap();
    let docs = facts.decls.iter().filter_map(|(_, decl)| Some((facts.text(decl.name), decl.doc.as_deref()?)));
    assert_eq!(docs.collect::<Vec<_>>(), [
        ("one", "one"), ("two", "two"), ("Box", "Box"), ("run", "run"), ("run", "outside"), ("LIMIT", "LIMIT"), ("Near", "Near"),
    ]);
}

#[test]
fn a_body_outside_of_its_class_says_that_the_class_is_there() {
    let kit = "struct Row { int size(); };
#ifndef KIT_SMALL
class Box { public: int fill(Row *row); int all(); static int held;
#ifdef KIT_MORE
  int more();
#endif
};
#endif
";
    let main = "#include \"kit.h\"
int Box::fill(Row *row) { more(); return row->size() + all() + held; }
int use(Row *row) { return row->size() + Box::held; }
";
    check(&[("kit.h", kit), ("main.cpp", main)], &[
        ("main.cpp", "int |Box::fill", "class |Box"),
        ("main.cpp", "fill(|Row", "struct |Row"),
        ("main.cpp", "return row->|size() + all", "int |size"),
        ("main.cpp", "+ |all()", "int |all"),
        ("main.cpp", "+ |held; }\nint use", "static int |held"),
        // Another build has the class without the function, and nothing here says that the class is there.
        ("main.cpp", "{ |more()", "~int |more"),
        ("main.cpp", "+ |Box::held", "~class |Box"),
    ]);
}

#[test]
fn what_no_include_reaches_hides_nothing() {
    let kit = "namespace ui { struct Panel { int area(); }; }\nstruct Order { int total(); };\n";
    let main = "#include \"kit.hpp\"\nint ui::Panel::area() { return 8; }\nint cost() { return 10; }\nint Order::total() { return cost(); }\n";
    let space = "namespace ui { namespace Panel { int height(); } }\n";
    let member = "struct Order { int cost(); };\nint Order::cost() { return 3; }\n";
    check(&[("kit.hpp", kit), ("main.cpp", main), ("space.hpp", space), ("other.cpp", member)], &[
        ("main.cpp", "ui::|Panel", "struct |Panel"),
        ("main.cpp", "return |cost()", "int |cost() { return 10"),
    ]);
    // The same for a namespace that is open around the use.
    let kit = "namespace kit { int run(); }\nint size();\n";
    let main = "#include \"kit.hpp\"\nnamespace kit { int run() { return size(); } }\n";
    let other = "namespace kit { int size(long); }\n";
    check(&[("kit.hpp", kit), ("main.cpp", main), ("other.hpp", other)], &[("main.cpp", "return |size", "int |size();")]);
    // With the include the namespace and the member are there.
    let main = "#include \"space.hpp\"\nint ui::Panel::height() { return 8; }\nstruct Order { int total(); int cost(); };\nint cost();\nint Order::total() { return cost(); }\n";
    check(&[("space.hpp", space), ("main.cpp", main)], &[("main.cpp", "ui::|Panel", "namespace |Panel"), ("main.cpp", "return |cost()", "total(); int |cost")]);
}

#[test]
fn an_enum_can_have_names_in_an_arm() {
    for path in ["main.c", "main.cpp"] {
        let main = "#define EXTRA 1\nenum { SMALL = 1,\n#ifdef EXTRA\n  MEDIUM = 2,\n#else\n  OTHER = 4,\n#endif\n  LARGE = MEDIUM };\nint use(void) { return MEDIUM + OTHER + LARGE; }\n";
        check(&[(path, main)], &[
            (path, "= |MEDIUM }", "  |MEDIUM = 2"),
            (path, "return |MEDIUM", "  |MEDIUM = 2"),
            (path, "+ |OTHER", "~  |OTHER = 4"),
            (path, "+ |LARGE", "|LARGE = MEDIUM"),
        ]);
    }
}

#[test]
fn a_call_in_an_arm_means_the_body_beside_it() {
    let main = "#ifdef KIT_LOG\nstatic int log(void) { return 1; }\nint first(void) { return log(); }\n#else\nstatic int log(void) { return 2; }\n#endif\nint second(void) { return log() + 1; }\n";
    for path in ["main.c", "main.cpp"] {
        check(&[(path, main)], &[(path, "return |log();", "int |log(void) { return 1"), (path, "return |log() +", "~int |log(void) { return 2")]);
    }
}

#[test]
fn a_module_has_a_name() {
    let core = "export module kit.core;\nexport int twice(int by) { return by; }\n";
    let other = "export module other;\nexport import kit.core;\n";
    let main = "import other;\nimport kit.core;\nint other;\n";
    check(&[("core.cppm", core), ("other.cppm", other), ("own.cpp", "module kit.core;\n"), ("main.cpp", main)], &[
        ("main.cpp", "import |other", "export module |other"),
        ("main.cpp", "import kit.|core", "core.cppm:1:15 kit.core"),
        ("other.cppm", "import |kit.core", "core.cppm:1:15 kit.core"),
        ("own.cpp", "module |kit.core", "core.cppm:1:15 kit.core"),
    ]);
}
