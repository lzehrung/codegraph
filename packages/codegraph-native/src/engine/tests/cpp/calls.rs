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
