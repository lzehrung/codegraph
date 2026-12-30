//! What go-to-definition opens where nobody can prove what a name means. What nobody has read never ends the search, while
//! lists keep the doubt.

use super::support::{declared_in, file_id, offset_of, place, uses_of, Fixture};
use crate::engine::answers::{definition, left_out, Answer, Declared, Purpose};
use crate::engine::generation::Generation;

const OTHER: &str = "in another build";

fn shown(generation: &Generation, to: Declared) -> String {
    let facts = generation.facts(to.file).unwrap();
    let decl = &facts.decls[to.decl];
    place(generation, to.file, decl.span.start, facts.text(decl.name))
}

/// The answer for the name behind the `|` of a quote from the last file.
fn opened(files: &[(&str, &str)], quote: &str) -> String {
    let now = Fixture::new(files).now();
    let (path, text) = files[files.len() - 1];
    let file = file_id(&now, path);
    let (line, column) = now.facts(file).unwrap().lines.line_and_column(offset_of(path, text, quote));
    let answer = |generation: &Generation| match definition(generation, file, line, column) {
        Answer::Found(to, ..) => shown(generation, to),
        Answer::Likely(to, _) => format!("likely {}", shown(generation, to)),
        Answer::External => "outside".into(),
        Answer::Open(reason) => format!("{reason:?}"),
        Answer::LeftOut => OTHER.into(),
        _ => "nothing".into(),
    };
    let found = answer(&now);
    if found != OTHER {
        return found;
    }
    let text = |id| files.iter().find(|(path, _)| file_id(&now, path) == id).map(|(_, text)| text.to_string());
    let texts = left_out(&now, file, line, column).into_iter().map(|id| (id, text(id).unwrap())).collect();
    let other = now.in_other_build(texts, line as usize - 1, 1);
    format!("{OTHER} {}", other.map_or("nobody knows".into(), |other| answer(&other)))
}

/// An expected declaration is quoted with a `|` in front of its name, behind the word for how sure the answer is.
fn check(files: &[(&str, &str)], expected: &[(&str, &str, &str)]) {
    let now = Fixture::new(files).now();
    for (quote, how, declared) in expected {
        let has = |text: &str| !declared.is_empty() && text.contains(&declared.replacen('|', "", 1));
        let holder = files.iter().find(|(_, text)| has(text));
        let at = holder.map(|(path, text)| shown(&now, declared_in(&now, path, text, declared)));
        let wanted = [*how, &at.unwrap_or_default()].join(" ");
        assert_eq!(opened(files, quote), wanted.trim(), "{quote}");
    }
}

#[test]
fn a_loop_parsed_as_an_if_branch_still_shadows_the_outer_value() {
    let source = "val step = 0\nfun walk(flag: Boolean, steps: List<Int>) {\n if (flag)\n  for (step in steps)\n   println(step)\n println(step + 1)\n}";
    check(
        &[("Walk.kt", source)],
        &[
            ("println(|step)", "", "for (|step"),
            ("println(|step +", "", "val |step"),
            ("in |steps", "", "flag: Boolean, |steps"),
        ],
    );
}

#[test]
fn a_receiver_in_an_unread_lambda_is_not_the_enclosing_class() {
    let source = "class Owner { fun go() = outside { this } }";
    check(&[("Use.kt", source)], &[("{ |this", "Unsupported", "")]);
}

#[test]
fn a_smart_cast_to_a_library_type_can_hide_an_outer_extension_property() {
    let text = "import java.lang.reflect.Type\nimport java.lang.reflect.ParameterizedType\nval Type.rawType: Int get() = 1\nfun Type.read() = when(this) { is ParameterizedType -> rawType; else -> rawType }";
    check(
        &[("Use.kt", text)],
        &[("ParameterizedType -> |rawType", "MayBeHidden", ""), ("else -> |rawType", "", "Type.|rawType")],
    );
}

#[test]
fn a_common_folder_does_not_see_actuals_in_sibling_platform_folders() {
    let common = ("common/Api.kt", "package p\nexpect class Lock\nexpect fun Lock.locked(): Int");
    let jvm = ("jvm/Api.kt", "package p\nactual class Lock\nactual fun Lock.locked() = 1");
    let native = ("native/Api.kt", "package p\nactual class Lock\nactual fun Lock.locked() = 2");
    let caller = ("common/Use.kt", "package p\nfun read(l: Lock) = l.locked()");
    check(
        &[common, jvm, native, caller],
        &[(": |Lock", "", "expect class |Lock"), ("l.|locked", "", "expect fun Lock.|locked")],
    );
}

#[test]
fn unknown_source_sets_do_not_choose_an_actual_type_by_proximity() {
    let common = ("shared/Api.kt", "package lib\nexpect class Lock");
    let first = ("one/Api.kt", "package lib\nactual class Lock");
    let other = ("two/Api.kt", "package lib\nactual class Lock\nfun Lock.go() = 1");
    check(&[common, first, other], &[("fun |Lock", "Unsupported", "")]);
}

/// The base of a class comes from a package and could have each of these names.
#[test]
fn an_unread_base_leaves_the_names_further_out() {
    let kit =
        "namespace Kit; public static class Rules { public const int Limit = 1; public static int Of(int by) => by; }";
    let user = "using static Kit.Rules; using Package;
class Page : Controller {
  const int Most = 1; static int Twice(int by) => by; class Row { } static string Message;
  class Inner : Component { int Go() => Most + Limit + Twice(1) + Of(2) + Gone; Row row; }
  class Failure : System.Exception { string Go() => Message + Most; }
}";
    let files = [("kit.cs", kit), ("a.cs", user)];
    let expected = [
        ("=> |Most", "likely", "const int |Most"),
        ("+ |Limit", "likely", "const int |Limit"),
        ("+ |Twice", "likely", "static int |Twice"),
        ("+ |Of", "likely", "static int |Of"),
        ("+ |Gone", "outside", ""),
        ("|Row row", "", "class |Row"),
        // An exception has a message itself.
        ("=> |Message", "MayBeHidden", ""),
        ("+ |Most; }", "likely", "const int |Most"),
    ];
    check(&files, &expected);
    let now = Fixture::new(&files).now();
    let listed = uses_of(&now, "a.cs", user, "int |Most", Purpose::Read);
    assert_eq!(listed, ["OpenUse(MayBeHidden) a.cs:4:41 Most", "OpenUse(MayBeHidden) a.cs:5:63 Most"]);
}

/// The first in the order of the source counts, unless the arguments go better with another one.
#[test]
fn a_call_opens_one_of_several_methods_of_a_type() {
    let user =
        "using Package; class Kit { void Put(string name) { } void Put(Gone gone) { } void Put(Gone gone, int by) { }
void Set(int by, object it) { } void Set(object it, int by) { }
void Read(IDbCommand command) { } void Read(IDbConnection connection) { }
void Run(IPlan plan, string name) { } void Run(Gone[] all, string name) { } void Run(System.Action go, string name) { }
void Go(Missing it, DbConnection own) { Put(it.Size); Put(it.Size, 1); Set(it.Size, 1); Read(own);
Run(new Gone[] { }, \"\"); Run(() => { }, \"\"); } }";
    let expected = [
        ("|Put(it.Size);", "likely", "void |Put(string name)"),
        ("|Put(it.Size, 1)", "", "void |Put(Gone gone, int by)"),
        ("|Set(it.Size, 1)", "likely", "void |Set(object it, int by)"),
        ("|Read(own)", "likely", "void |Read(IDbConnection"),
        ("|Run(new", "", "void |Run(Gone[] all"),
        ("|Run(()", "likely", "void |Run(System.Action go"),
    ];
    check(&[("a.cs", user)], &expected);
}

/// Methods of two types are two things, a value of a package has methods of its own, and `object` has `Equals(one, other)`.
#[test]
fn a_guess_needs_more_than_a_name() {
    let user = "using Package; using One; using Two;
namespace One { static class A { public static int Grow(this Row row) => 1; } }
namespace Two { static class B { public static int Grow(this Row row) => 1; public static int Load(this ICommand command, string text) => 1; } }
class Use : Missing { bool Equals(Use other) => Equals(other, 1); bool Drop(int at) => true;
void Go(Row row, DbCommand command, Mode mode, string text) {
row.Grow(); command.Load(mode); command.Load(text); var made = new { row.Size }; Drop(text); } }";
    let expected = [
        ("row.|Grow()", "SeveralMembers", ""),
        ("command.|Load(mode)", "MayBeHidden", ""),
        ("command.|Load(text)", "likely", "static int |Load"),
        ("{ row.|Size", "outside", ""),
        ("=> |Equals", "outside", ""),
        ("|Drop(text)", "outside", ""),
    ];
    check(&[("a.cs", user)], &expected);
}

/// Two files that each have a type of one name are two programs, or neither compiles.
#[test]
fn a_type_in_the_same_file_comes_first() {
    let user = "class Use { object Go() => Access.Read; More more; } enum Access { None, Read }";
    let expected = [
        ("=> |Access", "likely", "enum |Access { None"),
        ("Access.|Read", "likely", "None, |Read"),
        ("|More more", "", "class |More"),
    ];
    check(&[("b.cs", "enum Access { Read } class More { }"), ("a.cs", user)], &expected);
}

/// A loop with a form that the grammar cannot read.
#[test]
fn a_loose_word_hides_no_variable() {
    let user = "class Use { void Go(int[] all, int[] some, int from) {
  for (var at = 0; at < 3; at++) {
    var one = all[at];
    if (one > 1) { all[at] = one; } else { some?[at - from] = one!; }
  }
} }";
    let expected = [
        ("var one = all[|at]", "likely", "var |at"),
        ("{ all[|at]", "likely", "var |at"),
        ("some?[|at", "likely", "var |at"),
        ("- |from]", "likely", "int |from"),
    ];
    check(&[("a.cs", user)], &expected);
}

/// Each build takes other parts of a text. A name in one of them means what it means in a build that has it.
#[test]
fn a_name_that_the_build_leaves_out_means_what_another_build_says() {
    let old = "\u{feff}#if OLD\nnamespace Kit { public class Box { public int Size; } }\n#endif\nclass Always { }\n";
    let new = "namespace Kit {\n#if OLD\npublic class Lid { public int Old; }\n#else\npublic class Lid { public int New; }\n#endif\n}\n";
    let user = "using Kit;
#if OLD
class Use { int Go(Box box, Lid lid, Always all) { var own = box.Size + lid.Old; return own + Gone; } }
#elif NET && MORE
class Use { int Do(Lid lid) => lid.New; }
#else
class Use { int Do(Lid lid) => lid.New; }
#endif
";
    let open = |user: &str, quote: &str| opened(&[("old.cs", old), ("new.cs", new), ("a.cs", user)], quote);
    let expected = [
        ("(|Box box", "old.cs:2:30 Box"),
        ("box.|Size", "old.cs:2:47 Size"),
        ("lid.|Old", "new.cs:3:31 Old"),
        ("|Always all", "old.cs:4:7 Always"),
        ("return |own", "a.cs:3:56 own"),
        ("+ |Gone", "outside"),
        ("Do(Lid lid) => lid.|New", "new.cs:5:31 New"),
    ];
    for (quote, declared) in expected {
        assert_eq!(open(user, quote), format!("{OTHER} {declared}"), "{quote}");
    }
    let never = "#if false\nclass Use { int Go(Kit.Lid lid) => lid.New; }\n#endif\n";
    assert_eq!(open(never, "lid.|New"), format!("{OTHER} nobody knows"));
}
