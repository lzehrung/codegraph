//! Which of several functions a call runs, by its arguments and by the object that it asks.

use super::names::check;

#[test]
fn the_arguments_choose_among_functions_of_one_name() {
    let kit = "#include <string>
struct Base { }; struct Row : Base { Row(); }; struct Shelf { }; enum Color { RED };
struct Text { Text(const char* from); };
struct Left; struct Right { Right(const Left& from); }; struct Left { Left(const Right& from); };
int by_circle(const Left& left, int by); int by_circle(const Row& row, int by);
int by_number(int by); int by_number(const char* text); int by_number(const std::string& text);
int by_size(float by); int by_size(double by);
int by_class(const Row& row); int by_class(const Shelf& shelf);
int by_base(const Base& row); int by_base(const Shelf& shelf);
int by_text(const Text& text); int by_text(const Shelf& shelf);
int by_pointer(Row* row); int by_pointer(Shelf* shelf);
template <class T> int by_any(T value); int by_any(int value);
int by_second(int first, Row* row); int by_second(int first, int by);
int by_rest(const char* text, ...); int by_rest(Row row, int by);
enum Kind { SMALL, LARGE }; int by_kind(Kind kind); int by_kind(const char* text);
int by_luck(int by); int by_luck(long by);
template <class T> int by_name(T value); int by_name(int value);
template <class T, KIT_ENABLE_IF(sizeof(T::size) != 0)> int by_part(T* row, int by); int by_part(Row* row, ...);
struct Table {
  Row& row(); const Row& row() const;
  int own() { return row().at(1); }
  int same() const { return row().size; }
  void put(int by); void put(const char* text);
  Row held;
};
Table& table(); const Table& fixed();
";
    let main = "#include \"kit.h\"
void use(Row row, Shelf* shelf, const Table& kept, Table open, std::string text, int by, Unknown odd) {
  by_number(1); by_number(\"two\"); by_number(text); by_number(by + 3);
  by_size(4.5); by_size(5.5f);
  by_class(row); by_class(*shelf); by_base(row); by_text(\"nine\"); by_circle(row, 1);
  by_pointer(&row); by_pointer(shelf); by_any(12); by_any(\"13\");
  by_second(14, &row); by_second(15, by); by_rest(\"16\", 1); by_rest(row, 17);
  kept.row(/*18*/); open.row(/*19*/); table().row(/*20*/); fixed().row(/*21*/);
  std::vector<Table> tables; const std::vector<Table>& kept_all = tables; by_name<int>(27); by_part(&row, 28);
  tables.back().row(/*29*/); kept_all.back().row(/*30*/);
  by_kind(LARGE);
  open.put(22); open.put(\"23\"); by_luck(24.5); by_class(odd);
}
int Table::late() { return row(/*26*/).size; }
";
    check(&[("kit.h", kit), ("main.cpp", main)], &[
        ("main.cpp", "|by_number(1)", "int |by_number(int by)"),
        ("main.cpp", "|by_number(\"two\")", "int |by_number(const char* text)"),
        ("main.cpp", "|by_number(text)", "int |by_number(const std::string& text)"),
        ("main.cpp", "|by_number(by + 3)", "int |by_number(int by)"),
        ("main.cpp", "|by_size(4.5)", "int |by_size(double by)"),
        ("main.cpp", "|by_size(5.5f)", "int |by_size(float by)"),
        ("main.cpp", "|by_class(row)", "int |by_class(const Row& row)"),
        ("main.cpp", "|by_class(*shelf)", "int |by_class(const Shelf& shelf)"),
        ("main.cpp", "|by_base(row)", "int |by_base(const Base& row)"),
        ("main.cpp", "|by_text(\"nine\")", "int |by_text(const Text& text)"),
        ("main.cpp", "|by_circle(row", "int |by_circle(const Row& row, int by)"),
        ("main.cpp", "|by_pointer(&row)", "int |by_pointer(Row* row)"),
        ("main.cpp", "|by_pointer(shelf)", "int |by_pointer(Shelf* shelf)"),
        ("main.cpp", "|by_any(12)", "int |by_any(int value)"),
        ("main.cpp", "|by_any(\"13\")", "int |by_any(T value)"),
        ("main.cpp", "|by_second(14", "int |by_second(int first, Row* row)"),
        ("main.cpp", "|by_second(15", "int |by_second(int first, int by)"),
        ("main.cpp", "|by_rest(\"16\"", "int |by_rest(const char* text, ...)"),
        ("main.cpp", "|by_rest(row", "int |by_rest(Row row, int by)"),
        ("main.cpp", "kept.|row(", "const Row& |row() const"),
        ("main.cpp", "open.|row(", "  Row& |row();"),
        ("main.cpp", "table().|row(", "  Row& |row();"),
        ("main.cpp", "fixed().|row(", "const Row& |row() const"),
        ("main.cpp", "return |row(/*26*/", "  Row& |row();"),
        ("kit.h", "same() const { return |row()", "const Row& |row() const"),
        ("kit.h", "own() { return |row()", "  Row& |row();"),
        ("main.cpp", "row(/*26*/).|size", "open"),
        ("main.cpp", "open.|put(22)", "void |put(int by)"),
        ("main.cpp", "open.|put(\"23\")", "void |put(const char* text)"),
        ("main.cpp", "|by_kind(LARGE)", "int |by_kind(Kind kind)"),
        ("main.cpp", "|by_name<int>(27)", "int |by_name(T value)"),
        ("main.cpp", "|by_part(&row, 28)", "open"),
        ("main.cpp", "tables.back().|row(", "  Row& |row();"),
        ("main.cpp", "kept_all.back().|row(", "const Row& |row() const"),
        // Both take it as another number, and nobody knows what the last one is.
        ("main.cpp", "|by_luck(24.5)", "open"),
        ("main.cpp", "|by_class(odd)", "open"),
    ]);
}

#[test]
fn a_class_hides_what_it_takes_from_above() {
    let main = "struct Base { int f(int by) { return 1; } int f(long by) { return 2; } };
struct Row : Base { using Base::f; int f(int by) { return 0; } };
int use(Row row, long wide) { return row.f(1) + row.f(wide); }
";
    check(&[("main.cpp", main)], &[("main.cpp", "row.|f(1)", "; int |f(int by) { return 0"), ("main.cpp", "row.|f(wide)", "int |f(long by)")]);
}

#[test]
fn a_call_asks_for_the_function_that_takes_its_arguments_best() {
    let kit = "template <class T> int by_kind(T by); int by_kind(unsigned by);
int by_width(double by); int by_width(long double by); int by_width(int by);
template <class T> int by_type(T by); template <> int by_type<double>(double by);
int by_array(const int *by); template <int N> int by_array(int (&by)[N]);
template <class T> concept Row = requires(T by) { by.size(); };
template <Row T> int by_rule(T by); template <class T> int by_rule(T by);
template <class T> requires Row<T> int by_need(T by); int by_need(long by);
int by_alias(int by); int by_alias(long by);
namespace kit { struct Item { }; }
namespace view { namespace kit { struct Item { }; } int read(::kit::Item by); int read(kit::Item by); }
struct Point { int mark(int by); }; struct Left : Point { }; struct Right { int mark(double by); };
struct Leaf : Left, Right { using Left::mark; using Right::mark; };
template <class T> struct Safe; template <class T> int show(const Safe<T> &by);
template <class T> struct Safe { friend int show<T>(const Safe &by); };
";
    let main = "#include \"kit.h\"
int use(float some, char letter, int32_t whole, Leaf leaf, Safe<int> safe) {
  int rows[2]; by_kind(1u); by_kind(2); by_kind<unsigned>(3u);
  by_width(4.L); by_width(some); by_width(letter); by_type(5.5); by_type(6); by_type(rows);
  by_array(rows); by_rule(7); by_need(8); by_alias(whole);
  view::read(view::kit::Item{}); view::read(::kit::Item{});
  return leaf.mark(9) + leaf.mark(9.5) + show(safe);
}
";
    check(&[("kit.h", kit), ("main.cpp", main)], &[
        ("main.cpp", "|by_kind(1u)", "int |by_kind(unsigned by)"),
        ("main.cpp", "|by_kind(2)", "int |by_kind(T by)"),
        ("main.cpp", "|by_kind<unsigned>", "int |by_kind(T by)"),
        ("main.cpp", "|by_width(4.L)", "int |by_width(long double by)"),
        ("main.cpp", "|by_width(some)", "int |by_width(double by)"),
        ("main.cpp", "|by_width(letter)", "int |by_width(int by)"),
        ("main.cpp", "|by_type(5.5)", "int |by_type<double>"),
        ("main.cpp", "|by_type(6)", "int |by_type(T by)"),
        ("main.cpp", "|by_array(rows)", "open"),
        ("main.cpp", "|by_rule(7)", "open"),
        ("main.cpp", "|by_need(8)", "open"),
        // Nobody says here which number `int32_t` is.
        ("main.cpp", "|by_alias(whole)", "open"),
        ("main.cpp", "|read(view", "int |read(kit::Item by)"),
        ("main.cpp", "|read(::kit", "int |read(::kit::Item by)"),
        ("main.cpp", "leaf.|mark(9)", "int |mark(int by)"),
        ("main.cpp", "leaf.|mark(9.5)", "int |mark(double by)"),
        ("main.cpp", "|show(safe)", "int |show(const Safe<T> &by)"),
        ("kit.h", "friend int |show<T>", "~int |show(const Safe<T> &by)"),
    ]);
}

#[test]
fn a_using_takes_what_stands_before_it() {
    let main = "namespace kit { int print(long by) { return 1; } int plain(long by) { return 1; } }
using kit::print; using kit::plain;
namespace kit { int print(int by) { return 2; } }
int use() { return print(7) + kit::print(8) + plain(9); }
";
    check(&[("main.cpp", main)], &[
        ("main.cpp", "return |print(7)", "~int |print(long by)"),
        ("main.cpp", "kit::|print(8)", "int |print(int by)"),
        ("main.cpp", "|plain(9)", "int |plain(long by)"),
    ]);
}
