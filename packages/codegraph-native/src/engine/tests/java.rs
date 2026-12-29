//! Java names in order, and what a missing file changes.
use super::stored::{kept, reopen};
use super::support::{ask, declared_in, everything, Fixture};
use crate::engine::answers::{references, Purpose};

fn check(files: &[(&str, &str)], source: &str, sites: &[(&str, &str)]) {
    let files: Vec<_> = files.iter().copied().chain([("Use.java", source)]).collect();
    let g = Fixture::new(&files).now();
    for &(at, wanted) in sites {
        let found = ask(&g, "Use.java", source, at);
        if wanted.is_empty() {
            assert!(
                matches!(&found[..],[one] if one.starts_with("Unresolved(")||one.starts_with("Ambiguous(")),
                "{at}: {found:?}"
            );
        } else {
            let (file, quote) = wanted.split_once(':').unwrap_or(("Use.java", wanted));
            let (_, text) = files.iter().find(|(p, _)| *p == file).unwrap();
            let decl = declared_in(&g, file, text, quote);
            let expected = ask(&g, file, text, quote);
            assert!(expected[0].starts_with(file), "{wanted}: {expected:?}");
            assert_eq!(found[0], expected[0], "{at}");
            let rename = references(&g, decl, Purpose::Rename, 1);
            assert!(!rename.is_complete() || !rename.obstacles.is_empty(), "{wanted}");
        }
    }
}
#[test]
fn identifier_ignorable_characters_do_not_create_another_type() {
    check(
        &[("A.java", "package lib; class A\u{200c} {}")],
        "package lib; class Use { A field; }",
        &[("|A field", "A.java:class |A")],
    );
}

#[test]
fn a_qualified_doc_link_names_only_the_last_type_and_not_the_argument_list() {
    let text = "class Outer { static class Child {} }
/** See {@link Outer.Child#f(Outer)}. */
// formatter:off
class Use { Outer.Child child; }";
    check(
        &[],
        text,
        &[("link |Outer", ""), (".|Child#", "class |Child"), ("f(|Outer", ""), (".|Child child", "class |Child")],
    );
}

#[test]
fn a_single_import_wins_then_the_package_then_imports_on_demand() {
    let files = [
        ("A.java", "package first; public class A { public static class Item {} }"),
        ("B.java", "package second; public class A {} class Item {} class B {}"),
        ("C.java", "package here; class A {} class B {}"),
    ];
    check(
        &files,
        "package here; import second.*; import first.A; import static first.A.Item;
class Use { A a; B b; Item i; A.Item j; second.A k; }",
        &[
            ("first.|A;", "A.java:class |A"),
            ("|A a", "A.java:class |A"),
            ("|B b", "C.java:class |B"),
            ("|Item i", "A.java:class |Item"),
            ("A.|Item j", "A.java:class |Item"),
            ("second.|A k", "B.java:class |A"),
        ],
    );
    check(&files, "package here; import missing.A; class Use { A a; }", &[("|A a", "")]);
    check(
        &files,
        "import first.*; import second.*; class Use { A a; B b; }",
        &[("|A a", ""), ("|B b", "B.java:class |B")],
    );
}

#[test]
fn types_and_values_have_distinct_scopes_and_methods_are_not_locals() {
    let text = "class T {} class Use<T> { T first; <T> T id(T T) { T copy = T; return copy; }
void go(){ class T {} T t = new T(); t.run(); run(); int run = 0; use(run); } T last; }";
    check(
        &[],
        text,
        &[
            ("|T first", "Use<|T"),
            ("|T id", " <|T> T id"),
            ("|T copy", " <|T> T id"),
            ("= |T;", "id(T |T"),
            ("return |copy", "T |copy"),
            ("|T t =", "go(){ class |T"),
            ("new |T", "go(){ class |T"),
            ("|T last", "Use<|T"),
            ("t.|run", ""),
            ("; |run();", ""),
            ("use(|run)", "int |run"),
        ],
    );
}

#[test]
fn patterns_resources_loops_and_lambdas_only_bind_their_own_bodies() {
    let source = "class Use { void f(Object o, String[] values) {
if(o instanceof String s && s.isEmpty()) print(s); else print(s);
if(!(o instanceof String name)) return; print(name);
for(String x: values) { task(x, y -> print(y)); } print(x);
try(Resource r = open()) { run(r); } catch(Exception e) { log(e, r); }
switch(o){ case Pair(String z, var v) when ok(z) -> print(v); default -> print(z); }
} } record Pair(String a, String b) {}";
    check(
        &[],
        source,
        &[
            ("&& |s", "String |s"),
            ("print(|s)", "String |s"),
            ("else print(|s)", ""),
            ("print(|name)", "String |name"),
            ("task(|x", "String |x"),
            ("print(|y)", "|y ->"),
            ("print(|x)", ""),
            ("run(|r)", "Resource |r"),
            ("log(|e", "Exception |e"),
            ("e, |r)", ""),
            ("ok(|z", "String |z"),
            ("print(|v)", "var |v"),
            ("default -> print(|z)", ""),
        ],
    );
}

#[test]
fn records_annotations_enums_and_documented_parameters() {
    let text = "@interface Mark { Class<?> type(); } enum Color { RED, BLUE }
/** @param <V> the value */
@Mark(type=Color.class) record Use<V>(V value) {
Use { require(value); }
/** Returns {@link Color#RED}.
 * @param count how many
 * @see Use
 */
Color get(int count){ return Color.RED; }
}";
    check(
        &[],
        text,
        &[
            ("@|Mark(", "interface |Mark"),
            ("type=|Color", "enum |Color"),
            ("param <|V", "Use<|V"),
            ("require(|value)", "V |value"),
            ("link |Color", "enum |Color"),
            ("Color#|RED", ""),
            ("param |count", "int |count"),
            ("see |Use", "record |Use"),
            ("Color.|RED", ""),
        ],
    );
}

#[test]
fn an_edit_reopens_only_files_that_asked_for_the_name() {
    let user = "package app; import kit.*; class Use { Later later; }";
    let tool = "package kit; public class Tool {}";
    let mut project = Fixture::new(&[
        ("Use.java", user),
        ("Tool.java", tool),
        ("Other.java", "package app; import kit.*; class Other { Tool t; }"),
    ]);
    let compare = |p: &Fixture| {
        let want = everything(&p.fresh());
        assert_eq!(everything(&p.now()), want);
        let (restored, stale) = reopen(p, &kept(&p.now()));
        assert!(stale.is_empty());
        assert_eq!(everything(&restored), want);
    };
    compare(&project);
    project.edit("More.java", Some("package kit; class More {}"));
    assert_eq!(project.last.dropped_results, 0);
    compare(&project);
    let later = "package kit; class Later {}";
    project.edit("More.java", Some(later));
    // The edited file and the reader of Later, but not the reader of Tool.
    assert_eq!(project.last.dropped_results, 2);
    compare(&project);
    assert!(ask(&project.now(), "Use.java", user, "|Later")[0].starts_with("More.java:"));
    project.rename("More.java", "Later.java");
    compare(&project);
    project.edit("Later.java", None);
    compare(&project);
    project.edit("Later.java", Some(later));
    compare(&project);
}
