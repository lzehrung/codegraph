//! What places say together about a name, and that nobody is asked twice.

use super::csharp::listed;
use super::support::{ask, file_id, Fixture};
use crate::engine::resolve::{said_together, Reason, Resolution, Said, Target};
use crate::engine::tables::{FileId, Symbol};
use crate::engine::work::{counted, Work};

const fn thing(stable: u64) -> Resolution {
    Resolution::Target(Symbol { file: FileId(0), stable })
}

const X: Said = Said::Here(thing(1));
const Y: Said = Said::Here(thing(2));

/// What places say together: `x`, or `x y | why` for one of several or something else, or that nobody has the name.
fn heard(places: &[Said], is_equal: bool, is_trusting: bool) -> String {
    let project = Fixture::new(&[("a.go", "package p\n")]);
    let (targets, rest) = said_together(&project.now(), places, is_equal, is_trusting);
    let mut names: Vec<_> = targets
        .iter()
        .map(|target| match target {
            Target::Declaration(Symbol { stable: 1, .. }) => "x",
            _ => "y",
        })
        .collect();
    names.sort_unstable();
    let rest = rest.map(|rest| match rest {
        Resolution::External => "outside".into(),
        Resolution::NotAReference => "nobody".into(),
        Resolution::Ambiguous(why) | Resolution::Unresolved(why) => format!("{why:?}"),
        other => format!("{other:?}"),
    });
    let names = (!names.is_empty()).then(|| names.join(" "));
    names.into_iter().chain(rest).collect::<Vec<_>>().join(" | ")
}

/// Each row: what a nearer place says, and the answer if `y` stands further out, if the platform has the name there, and if
/// nobody else has it.
#[test]
fn a_nearer_place_leaves_its_doubt() {
    let missing = Said::Missed(Reason::MissingModule);
    let rows: [(&str, Said, [&str; 3]); 9] = [
        ("no", Said::No, ["y", "outside", "nobody"]),
        ("here", X, ["x", "x", "x"]),
        ("perhaps", Said::Perhaps(thing(1)), ["x y | SeveralMembers", "x | MayBeHidden", "x | Unsupported"]),
        ("perhaps the same", Said::Perhaps(thing(2)), ["y", "y | MayBeHidden", "y | Unsupported"]),
        ("given", Said::Given, ["outside", "outside", "outside"]),
        ("missed", missing, ["y", "outside", "MissingModule"]),
        ("outside", Said::Outside(None), ["y | MayBeHidden", "outside", "outside"]),
        ("outside, and why", Said::Outside(Some(Reason::TooFar)), ["y | MayBeHidden", "outside", "TooFar"]),
        ("unread", Said::Unread(Reason::TooFar), ["TooFar", "TooFar", "TooFar"]),
    ];
    for (name, nearer, expected) in rows {
        let further = [&[nearer, Y][..], &[nearer, Said::Given], &[nearer]];
        assert_eq!(further.map(|places| heard(places, false, false)), expected, "{name}");
        // What nobody could read ends no search for somebody who wants to know what is likely.
        let likely = match nearer {
            Said::Here(found) | Said::Perhaps(found) if found == thing(1) => "x",
            Said::Given => "outside",
            _ => "y",
        };
        assert_eq!(heard(&[nearer, Y], false, true), likely, "{name}, likely");
    }
    // For somebody who wants to know what is likely, nobody has what nobody has read.
    let unread = Said::Unread(Reason::TooFar);
    assert_eq!(
        [&[unread][..], &[unread, missing]].map(|places| heard(places, false, true)),
        ["nobody", "MissingModule"]
    );
    assert_eq!([X, Said::Perhaps(thing(1))].map(|own| heard(&[unread, own], true, true)), ["x", "x"]);
    // Every doubt on the way counts, and the last reason says why nobody has the name.
    let far = [Said::Perhaps(thing(1)), Said::Outside(None), missing, Said::Missed(Reason::TooFar)];
    assert_eq!(heard(&far, false, false), "x | MayBeHidden");
    assert_eq!(heard(&far[1..], false, false), "TooFar");
}

/// Of places with one rank, the one that has a type or a value is certain, because two of them would not compile.
#[test]
fn places_of_one_rank_are_asked_together() {
    let (unread, missed) = (Said::Unread(Reason::TooFar), Said::Missed(Reason::MissingModule));
    let (outside, perhaps) = (Said::Outside(None), Said::Perhaps(thing(2)));
    let rows: [(Said, Said, &str); 23] = [
        (X, Said::No, "x"),
        (X, X, "x"),
        (X, Y, "x y | MayBeHidden"),
        (X, perhaps, "x"),
        (X, Said::Given, "x"),
        (X, missed, "x"),
        (X, outside, "x"),
        (X, unread, "x"),
        (Said::Given, Said::No, "outside"),
        (Said::Given, perhaps, "outside"),
        (Said::Given, unread, "outside"),
        (Said::Given, outside, "outside"),
        (Said::Given, missed, "outside"),
        // Nobody knows what the unread one has, so it must not close the lists of other declarations.
        (unread, perhaps, "TooFar"),
        (unread, outside, "TooFar"),
        (unread, missed, "TooFar"),
        (unread, Said::No, "TooFar"),
        (perhaps, Said::Perhaps(thing(1)), "x y | SeveralMembers"),
        (perhaps, outside, "y | Unsupported"),
        (perhaps, missed, "y | Unsupported"),
        (perhaps, Said::No, "y | Unsupported"),
        (outside, missed, "MissingModule"),
        (outside, Said::No, "outside"),
    ];
    for (one, other, expected) in rows {
        assert_eq!(heard(&[one, other], true, false), expected, "{one:?}, {other:?}");
        assert_eq!(heard(&[other, one], true, false), expected, "{other:?}, {one:?}");
    }
}

/// A second walk over the scopes for the same name would show here.
#[test]
fn each_place_is_asked_once_for_a_name() {
    let asked = |files: &[(&str, &str)]| {
        let now = Fixture::new(files).now();
        let (_, counts) = counted(|| now.results(file_id(&now, files[0].0)).is_some());
        counts.get(&Work::PlacesAsked).copied().unwrap_or_default()
    };
    let nested = |body: &str| {
        let text = format!("class Outer {{ class Middle {{ class Inner {{ void Go() {{ {body} }} }} }} }}");
        asked(&[("a.cs", &format!("namespace Kit {{ {text} }}"))])
    };
    // Three types, the namespace, the file, and whether a part of the project is unreadable.
    for call in ["Fill();", "Fill(1, 2);", "Fill<int>(1);"] {
        assert_eq!(nested(call), 6, "{call}");
    }
    assert_eq!(nested(""), 0);
    let go = "package p\n\nfunc run() { fill() }\n";
    // An import, the package, imports without a name, the words of the language.
    assert_eq!(asked(&[("a.go", go)]), 4);
    assert_eq!(asked(&[("a.go", go), ("b.go", "package p\n\nfunc fill() {}\n")]), 2);
    assert_eq!(asked(&[("a.go", &format!("{go}\nfunc fill() {{}}\n"))]), 0);
    // Only the names of the body count here, and not those of the declarations around it.
    let own = |of: &dyn Fn(&str) -> usize, body: &str| of(body) - of("");
    let java = |body: &str, more: &str| {
        let around = |body: &str| {
            let text = format!("class Outer {{ class Inner {{ void go() {{ {body} }} }} {more} }}");
            asked(&[("Outer.java", &format!("package p; import static far.Kit.*; {text}"))])
        };
        own(&around, body)
    };
    // Two types, the file, and what its static imports bring.
    assert_eq!(java("fill();", ""), 4);
    assert_eq!(java("fill(1);", "void fill(int by) {}"), 2);
    assert_eq!(java("size = 1;", ""), 4);
    let kotlin = |body: &str, more: &str| {
        let around = |body: &str| {
            asked(&[("Outer.kt", &format!("package p\nclass Outer {{ {more}\nfun String.go() {{ {body} }} }}"))])
        };
        own(&around, body)
    };
    // The receiver of the function, the type, the file, and the words of the language.
    assert_eq!(kotlin("fill()", ""), 4);
    assert_eq!(kotlin("fill(1)", "fun fill(by: Int) {}"), 2);
    assert_eq!(kotlin("size", "val size = 1"), 2);
}

/// Every `import x.*` is one question to the tables, also if the first of them has the name.
#[test]
fn each_star_import_is_asked_once_for_a_name() {
    let reads = |stars: usize, body: &str| {
        let imports: String = (0..stars).map(|n| format!("import s{n}.*\n")).collect();
        let text = format!("package app\n{imports}{body}\n");
        let now = Fixture::new(&[("Use.kt", text.as_str()), ("Token.kt", "package s0\nclass Token")]).now();
        let (_, counts) = counted(|| now.results(file_id(&now, "Use.kt")).is_some());
        counts.get(&Work::TableReads).copied().unwrap_or_default()
    };
    let own = |stars: usize| reads(stars, "fun go(token: Token) = 1") - reads(stars, "fun go() = 1");
    let (two, six) = (own(2), own(6));
    // Two questions find out for the whole file whether a star means a package or a class, and two ask for the name.
    assert_eq!(six - two, 4 * 4, "{two} -> {six}");
}

/// Only a method, or a value that somebody can call, ends the search for what a call runs. What stands behind anything else of
/// the name is no more than likely.
#[test]
fn a_call_passes_over_what_nobody_can_call() {
    let meant = |member: &str| {
        let inner = format!("class Inner {{ {member} void Go() => Fill(1); }}");
        let text = format!("class Outer {{ static void Fill(int by) {{ }} {inner} }}");
        ask(&Fixture::new(&[("a.cs", &text)]).now(), "a.cs", &text, "=> |Fill(1)")
    };
    assert_eq!(meant(""), ["a.cs:1:27 Fill"]);
    for member in [
        "int Fill;",
        "int Fill { get; }",
        "class Fill { }",
        "\n#if OLD\nvoid Fill(int by) { }\n#else\nint Fill;\n#endif\n",
    ] {
        assert_eq!(meant(member), ["one of a.cs:1:27 Fill"], "{member}");
    }
    // These can be called, whether or not the arguments fit.
    assert_eq!(meant("static void Fill(string by) { }"), ["a.cs:1:70 Fill"]);
    for (kind, column) in [("System.Action<int>", 77), ("event System.Action<int>", 83), ("dynamic", 66)] {
        assert_eq!(meant(&format!("{kind} Fill;")), [format!("a.cs:1:{column} Fill")]);
    }
    // Nobody knows whether this type of a package is one for functions.
    assert_eq!(meant("Gone Fill;"), ["one of a.cs:1:63 Fill + a.cs:1:27 Fill"]);
    // A namespace is no member. It ends the search, and the program does not compile.
    let brought = |other: &str| {
        let kit = format!("namespace Kit {{ static class Tools {{ public static int Fill(int by) => by; }} }} {other}");
        let user = "using static Kit.Tools; class User { int Go() => Fill(1); }";
        ask(&Fixture::new(&[("kit.cs", &kit), ("a.cs", user)]).now(), "a.cs", user, "=> |Fill(1)")
    };
    assert_eq!(brought("class Fill { }"), ["one of kit.cs:1:56 Fill"]);
    assert_eq!(brought("namespace Fill { class Any { } }"), ["External"]);
    assert_eq!(brought("namespace Far.Fill { class Any { } }"), ["kit.cs:1:56 Fill"]);
}

/// A method above in a type that nobody understood is one of the project as well.
#[test]
fn an_unknown_base_keeps_the_lists_of_its_methods_open() {
    let one = "namespace One { public class Base { public void Fill(long by) { } } }";
    let kits = [("one.cs", one), ("two.cs", "namespace Two { public class Base { } }")];
    let user =
        "using One; using Two; class User : Base { void Fill(string by) { } void Go(Gone it) => Fill(it.Size); }";
    let files = [kits[0], kits[1], ("a.cs", user)];
    let now = Fixture::new(&files).now();
    assert_eq!(ask(&now, "a.cs", user, "=> |Fill"), ["Unresolved(Unsupported)"]);
    // The list of the method that the call can run as well says so.
    let text = format!("{one} class Other {{ }}");
    let found = listed(&[("two.cs", kits[1].1), ("b.cs", user)], &text, "void |Fill(long");
    assert_eq!(found, ["OpenUse(Unsupported) b.cs:1:88 Fill"]);
    // One that the project gives the name to nothing is from a package, which has no method of the project.
    let user = "class User : IGone { void Fill(string by) { } void Go(Gone it) => Fill(it.Size); }";
    let open = |project: &str, far: &str| {
        let files = [(".csproj", project), ("far.cs", far), ("b.cs", user)];
        listed(&files, "class Other { public void Fill(long by) { } }", "void |Fill(long")
    };
    assert_eq!(open("?", ""), [""; 0]);
    for (project, far) in [("?", "namespace Far { class IGone { } }"), ("?\nIGone=Other", ""), ("?IGone=Other", "")] {
        assert_eq!(open(project, far), ["OpenUse(Unsupported) b.cs:1:67 Fill"], "{project} {far}");
    }
}
