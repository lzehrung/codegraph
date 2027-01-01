//! Every way to come by an object, each with a member asked of it that another type has as well.

use super::names::check;

const ROW: &str = "#pragma once
#include <vector>
struct Other { int measure() const; int size; Other *next; };
struct Row { int measure() const; int size; Row *next; static Row make(); static Row& only(); };
Row build(); Row* find(int by); const Row& last();
template <class T> struct Shelf {
  T held; T& get(); const T& get() const; T* begin(); T* end(); T* operator->(); T& operator*(); T& operator[](int at);
};
struct Rows : std::vector<Row> {};
struct Entry { int first; Row second; };
";

/// Asks for `measure` in each line, where it is the one of `Row`.
fn all_lead_to_row(lines: &[&str]) {
    let head = "#include \"row.h\"\n#include <map>\n#include <memory>\n";
    let expected: Vec<_> = lines.iter().map(|line| ("main.cpp", *line, "struct Row { int |measure")).collect();
    let text: String = lines.iter().zip(0..).map(|(line, at)| format!("void f{at}() {{ {} }}\n", line.replace('|', ""))).collect();
    check(&[("row.h", ROW), ("main.cpp", &format!("{head}{text}"))], &expected);
}

#[test]
fn a_value_that_the_code_makes_has_its_members() {
    all_lead_to_row(&[
        "Row a1; a1.|measure();",
        "Row a2{}; a2.|measure();",
        "Row a3(1); a3.|measure();",
        "auto a4 = Row(1); a4.|measure();",
        "auto a5 = Row{1}; a5.|measure();",
        "auto a6{Row{}}; a6.|measure();",
        "Row(6).|measure();",
        "Row{7}.|measure();",
        "auto a8 = new Row; a8->|measure();",
        "auto* a9 = new Row(9); (*a9).|measure();",
        "auto& b1 = last(); b1.|measure();",
        "build().|measure();",
        "const auto b2 = build(); b2.|measure();",
        "auto b3 = Row::make(); b3.|measure();",
        "Row::only().|measure();",
        "static_cast<Row*>(b4)->|measure();",
        "dynamic_cast<const Row&>(b5).|measure();",
        "auto b6 = b7 ? find(1) : nullptr; b6->|measure();",
        "Row b8[3]; b8[1].|measure();",
        "Row b9[3]; for (auto& each1 : b9) each1.|measure();",
        "if (auto* c1 = find(2)) c1->|measure();",
        "if (Row c2 = build(); c2.|measure()) {}",
        "for (Row* c3 = find(3); c3; c3 = c3->next) c3->|measure();",
        "auto c4 = [](const Row& c5) { return c5.|measure(); };",
        "auto c6 = []() -> Row { return {}; }; c6().|measure();",
        "auto c7 = [c8 = build()] { c8.|measure(); };",
        "Row (*c9)(); c9().|measure();",
        "using Line = Row; Line d1; d1.|measure();",
        "Row d2; decltype(d2) d3; d3.|measure();",
        "Row d4; Row& d5 = d4; d5.|measure();",
        "Row d6; (&d6)->|measure();",
        "extern Row* d7; d7[0].|measure();",
        "extern Row** d8; (*d8)->|measure();",
        "Entry d9; d9.second.|measure();",
        "auto [e1, e2] = Entry{}; e2.|measure();",
    ]);
}

#[test]
fn a_value_from_the_standard_library_has_its_members() {
    all_lead_to_row(&[
        "std::vector<Row> a1; a1[0].|measure();",
        "std::vector<Row> a2; a2.front().|measure();",
        "std::vector<Row> a3; a3.at(1).|measure();",
        "const std::vector<Row>& a4; for (const auto& each1 : a4) each1.|measure();",
        "std::vector<Row> a5; for (auto at1 = a5.begin(); at1 != a5.end(); ++at1) at1->|measure();",
        "std::vector<Row> a6; for (std::vector<Row>::const_iterator at2 = a6.begin();;) (*at2).|measure();",
        "std::vector<Row> a7; a7.back().|measure();",
        "std::vector<Row> a8; auto& a9 = a8.emplace_back(); a9.|measure();",
        "std::vector<std::unique_ptr<Row>> b1; b1[0]->|measure();",
        "std::vector<std::unique_ptr<Row>> b2; for (auto& each2 : b2) each2->|measure();",
        "std::vector<Row*> b3; for (auto* each3 : b3) each3->|measure();",
        "std::vector<Row> b4; b4.begin()->|measure();",
        "std::vector<Row> b5; b5.data()->|measure();",
        "std::vector<Row> b6; auto at3 = std::find_if(b6.begin(), b6.end(), 1); at3->|measure();",
        "std::vector<Row> b7; std::begin(b7)->|measure();",
        "std::unique_ptr<Row> c1; c1->|measure();",
        "std::unique_ptr<Row> c2; (*c2).|measure();",
        "std::unique_ptr<Row> c3; c3.get()->|measure();",
        "std::unique_ptr<Row[]> c4; c4[1].|measure();",
        "auto c5 = std::make_unique<Row>(5); c5->|measure();",
        "auto c6 = std::make_shared<Row>(); c6->|measure();",
        "std::weak_ptr<Row> c7; c7.lock()->|measure();",
        "std::weak_ptr<Row> c8; if (auto c9 = c8.lock()) c9->|measure();",
        "std::optional<Row> d1; d1->|measure();",
        "std::optional<Row> d2; d2.value().|measure();",
        "std::optional<Row> d3; (*d3).|measure();",
        "std::map<int, Row> e1; e1[1].|measure();",
        "std::map<int, Row> e2; e2.at(2).|measure();",
        "std::map<int, Row> e3; e3.find(3)->second.|measure();",
        "std::map<int, Row> e4; for (auto& each4 : e4) each4.second.|measure();",
        "std::map<int, Row> e5; for (const auto& [key1, value1] : e5) value1.|measure();",
        "std::map<int, Row> e6; auto at4 = e6.find(1); if (at4 != e6.end()) at4->second.|measure();",
        "std::map<Row, int> e7; for (const auto& [key2, value2] : e7) key2.|measure();",
        "std::pair<int, Row> f1; f1.second.|measure();",
        "std::pair<int, Row> f2; std::get<1>(f2).|measure();",
        "std::pair<Row, int> f3; auto [f4, f5] = f3; f4.|measure();",
        "std::tuple<int, Row> f6; std::get<1>(f6).|measure();",
        "std::variant<int, Row> f7; std::get<Row>(f7).|measure();",
        "auto f8 = std::make_pair(1, build()); f8.second.|measure();",
        "std::array<Row, 3> g1; for (auto& each5 : g1) each5.|measure();",
        "std::deque<Row> g2; g2.front().|measure();",
        "std::set<Row> g3; for (const Row& each6 : g3) each6.|measure();",
        "std::function<Row()> g4; g4().|measure();",
        "Row g5; std::move(g5).|measure();",
        "Row g6; auto g7 = std::ref(g6); g7.get().|measure();",
        "Rows g8; g8[0].|measure();",
        "Rows g9; for (auto& each7 : g9) each7.|measure();",
        "using namespace std; vector<Row> h1; h1[0].|measure();",
        "std::string h2; std::vector<Row> h3; h3[h2.size()].|measure();",
    ]);
}

#[test]
fn a_value_from_a_template_has_the_members_of_its_argument() {
    all_lead_to_row(&[
        "Shelf<Row> a1; a1.held.|measure();",
        "Shelf<Row> a2; a2.get().|measure();",
        "Shelf<Row> a3; a3->|measure();",
        "Shelf<Row> a4; (*a4).|measure();",
        "Shelf<Row> a5; a5[1].|measure();",
        "Shelf<Row> a6; for (auto& each1 : a6) each1.|measure();",
        "Shelf<Shelf<Row>> a7; a7.get().get().|measure();",
        "auto a8 = Shelf<Row>(); auto& a9 = a8.get(); a9.|measure();",
    ]);
}

#[test]
fn a_value_of_c_has_its_fields() {
    let kit = "typedef struct other { int size; struct other *next; } other_t;
typedef struct row { int size; struct row *next; struct { int by; } in; union { int wide; } u; } row_t;
row_t *row_find(int by); row_t row_build(void); extern row_t rows[4]; extern row_t *all[4];
struct table { row_t first; row_t *last; row_t each[3]; row_t *(*find)(int by); };
#define EACH(it) for (; it; it = it->next)
";
    let lines = [
        "row_t a1; a1.|size;",
        "struct row a2; a2.|size;",
        "row_t *a3; a3->|size;",
        "row_t *a4; (*a4).|size;",
        "row_t *a5; a5[2].|size;",
        "row_t a6; (&a6)->|size;",
        "rows[7].|size;",
        "all[8]->|size;",
        "(*all[9]).|size;",
        "(rows + 10)->|size;",
        "row_find(11)->|size;",
        "row_build().|size;",
        "((row_t *)a12)->|size;",
        "row_t *a13 = malloc(sizeof(*a13)); a13->|size;",
        "row_t a14 = { .|size = 14 };",
        "((row_t){ 15 }).|size;",
        "struct table a16; a16.first.|size;",
        "struct table *a17; a17->last->|size;",
        "struct table *a18; a18->each[18].|size;",
        "struct table *a19; a19->find(19)->|size;",
        "row_t *a20; a20->next->next->|size;",
        "row_t *(*a21)(int by); a21(21)->|size;",
        "row_t *a22; for (; a22; a22 = a22->next) a22->|size;",
        "row_t *a23; int b23 = b23 ? a23->|size : 0;",
        "row_t **a24; (*a24)->|size;",
        "row_t *a25; (a25++)->|size;",
        "row_t *a26; sizeof(a26->|size);",
        "(1 ? row_find(27) : 0)->|size;",
    ];
    let expected: Vec<_> = lines.iter().map(|line| ("main.c", *line, "struct row { int |size")).collect();
    let text: String = lines.iter().zip(0..).map(|(line, at)| format!("void f{at}(void) {{ {} }}\n", line.replace('|', ""))).collect();
    check(&[("kit.h", kit), ("main.c", &format!("#include \"kit.h\"\n{text}"))], &expected);
}
