//! Which member a name means in C#, and which of several methods a call runs.

use super::csharp::listed;
use super::support::{ask, everything, uses_of, Fixture, UNREAD};
use crate::engine::answers::{definition, Answer, Purpose};

/// What the names between `|` and the end of each word mean, in their order. The last line is asked about.
fn meant(files: &[(&str, &str)], text: &str) -> Vec<String> {
    let (mut plain, mut places) = (String::new(), Vec::new());
    for part in text.split('|') {
        places.push(plain.len());
        plain.push_str(part);
    }
    let files: Vec<_> = files.iter().copied().chain([("a.cs", plain.as_str())]).collect();
    let now = Fixture::new(&files).now();
    let at = |place: &usize| {
        let quote = format!("{}|{}", &plain[..*place], &plain[*place..]);
        ask(&now, "a.cs", &plain, &quote).join(" and ")
    };
    places[1..].iter().map(at).collect()
}

/// The place of a declaration in a text, as an answer names it.
fn at(file: &str, text: &str, quote: &str) -> String {
    let start = text.replace('|', "").find(&quote.replacen('|', "", 1)).unwrap() + quote.find('|').unwrap();
    let before = &text.replace('|', "")[..start];
    let line = before.matches('\n').count() + 1;
    let column = before.len() - before.rfind('\n').map_or(0, |at| at + 1) + 1;
    let word: String = text.replace('|', "")[start..].chars().take_while(|each| each.is_alphanumeric()).collect();
    format!("{file}:{line}:{column} {word}")
}

/// Asks for all names behind a `|` in the last text, and says by a quote of a declaration what each has to mean.
fn check_members(files: &[(&str, &str)], text: &str, expected: &[&str]) {
    let (found, own) = (meant(files, text), ("a.cs", text));
    let expected: Vec<_> = expected
        .iter()
        .map(|quote| {
            if !quote.contains('|') {
                return quote.to_string();
            }
            let all = files.iter().chain([&own]);
            let mut holding = all.filter(|(_, text)| text.replace('|', "").contains(&quote.replacen('|', "", 1)));
            let (file, text) = holding.next().unwrap_or_else(|| panic!("nobody declares {quote}"));
            at(file, text, quote)
        })
        .collect();
    assert_eq!(found, expected, "in\n{text}");
}

const SHAPES: &str = "namespace Shapes;
public class Shape { public int Area { get; set; } public Shape Outer; protected int Secret; public virtual void Draw(int size) { } }
public class Square : Shape { public int Side; public override void Draw(int size) { } public void Draw(string name) { } }
public class Decoy { public int Area; public int Side; public void Draw(int size) { } public Decoy Outer; }
public struct Size { public int Width; public static Size Empty; }
public class Shelf<T> { public T First; public T Get(int at) => First; public Shelf<T> Next() => this; public T this[int at] => First; }
public class Squares : Shelf<Square> { }
";

/// What nobody can call hides no method of a type above. For whoever only reads the name, it does.
#[test]
fn a_call_passes_over_a_field_to_a_method_above() {
    let parent =
        "class Parent { public int Fill(int by) => by; protected int Pour(long by) => 1; private int Own(int by) => 1;
public int this[int at] => at; public virtual int Mix(int by) => by; }
class Middle : Parent { public new int Fill => 1; public override int Mix(int by) => 2; public class Mix2 { } }";
    let text =
        "class Host { static int Fill(int by) => by; static int Own(int by) => by; static int Mix2(int by) => by;
class Low : Middle { int Pour; new string Mix; int Own;
int Go(Low it, Middle other) => |Fill(1) + base.|Fill(1) + it.|Fill(1) + other.|Fill(1) + |Fill + it.|Fill;
int More(Low it) => |Pour(1) + |Pour + |Mix(1) + it.|Mix(1) + |Own(1) + |Mix2(1); } }";
    let (method, property) = ("public int |Fill(int by)", "new int |Fill =>");
    let mixed = "override int |Mix(int by)";
    let (pour, own) = (["protected int |Pour", "int |Pour;"], ["static int |Own", "static int |Mix2"]);
    let first = [method, method, method, method, property, property];
    let expected = [&first[..], &pour, &[mixed, mixed], &own].concat();
    check_members(&[("parent.cs", parent)], text, &expected);
}

/// Without another class above it, the `base` of a class is an `object`.
#[test]
fn an_interface_gives_the_word_base_nothing() {
    check_members(
        &[],
        "using System; interface IShape { int Area(); string ToString(); } class Box : IShape { public int Area() => 1;
int Go(IShape it) => base.|ToString() + base.|Area() + ((IShape)this).|Area() + it.|Area(); }
class Low : Box, IShape { int Go() => base.|Area(); } class Far : IComparable { int Go() => base.|GetHashCode(); }",
        &["External", "External", "int |Area();", "int |Area();", "public int |Area", "External"],
    );
}

#[test]
fn a_handler_passes_the_written_type_to_the_event_argument_but_not_the_sender() {
    check_members(
        &[],
        "using System; class Box { public void Raise() {} }
class Use { event EventHandler<Box> Moved;
void Run() { Moved += (sender, it) => { it.|Raise(); sender.|ToString(); }; } }",
        &["void |Raise", "External"],
    );
}

#[test]
fn a_projected_collection_keeps_the_inherited_overload_of_its_written_element() {
    check_members(
        &[("kit.cs", SHAPES)],
        r#"using Shapes; using System.Linq; using System.Collections.Generic;
class User { void Run(List<Square> xs) {
    xs.Select(x => x).First().|Draw(1); xs.First().|Draw("square");
} }"#,
        &["override void |Draw", "void |Draw(string"],
    );
}

#[test]
fn a_member_is_found_by_the_type_of_the_value() {
    let kit = [("kit.cs", SHAPES)];
    let (area, side) = ("Shape { public int |Area", "Shape { public int |Side");
    // A property, one from a base, a chain, `this`, `base`, and what a method gives back.
    check_members(
        &kit,
        "using Shapes; class User : Square { Shape shape; Square Make() => null; void Go(Square square, Decoy decoy) {
square.|Side = 1; square.|Area = 2; shape.|Outer.|Area = 3; this.|Area = 4; base.|Side = 5; Make().|Side = 6; decoy.|Side = 7;
new Square().|Side = 8; ((Square)shape).|Side = 9; (shape as Square).|Side = 1; if (shape is Square own) own.|Side = 2; var it = Make(); it.|Side = 3; |Area = 4;
} }",
        &[
            side, area, "Shape |Outer", area, area, side, side, "Area; public int |Side", side, side, side, side, side, area,
        ],
    );
    // A `?` only makes another type of a value type.
    check_members(
        &kit,
        "using Shapes; class User { Square? square; Size? size; void Go() {
square?.|Side.ToString(); square!.|Side = 1; size?.|Width.ToString(); size.|Value.|Width = 1; size.|HasValue.ToString(); |Size.|Empty.|Width = 2;
} }",
        &[side, side, "Size { public int |Width", "External", "Size { public int |Width", "External", "struct |Size", "static Size |Empty", "Size { public int |Width"],
    );
    // What a generic type was given stands for its parameter, also behind a class that extends one.
    let first = "public T |First";
    check_members(
        &kit,
        "using Shapes; class User { Shelf<Square> shelf; Squares squares; Shelf<Decoy> decoys; void Go() {
shelf.|First.|Side = 1; shelf.|Next().|Get(0).|Side = 2; squares.|First.|Side = 3; squares.|Next().First.|Side = 4; shelf[0].|Side = 5; decoys.First.|Side = 6;
} }",
        &[first, side, "Shelf<T> |Next", "public T |Get", side, first, side, "Shelf<T> |Next", side, side, "Area; public int |Side"],
    );
}

#[test]
fn a_literal_and_a_pattern_name_members() {
    let kit = [("kit.cs", SHAPES)];
    let (area, side, width) = ("Shape { public int |Area", "Shape { public int |Side", "Size { public int |Width");
    check_members(
        &kit,
        "using Shapes; record Pair(int Left, Shape Right); class User { Square made = new() { |Side = 1, |Area = 2 }; Pair pair; Square Make() => new() { |Side = 3 };
void Take(Square square) { } void Go(object any) {
Take(new() { |Side = 4 }); made = new() { |Side = 5 }; var next = pair with { |Left = 6, |Right = new() { |Area = 7 } };
if (any is Square { |Side: 1, |Outer.|Area: 2 }) { } if (pair is { |Right: { |Area: 3 } own }) own.|Area = 1; var (left, right) = pair; right.|Area = 8;
var some = new { Side = 1, pair.|Left }; some.|Side.ToString(); some.|Left.ToString(); (int Width, Shape Shape) both = (1, made); both.|Width = 1; both.|Item2.|Area = 2; both.|Shape.|Area = 3;
Size[] sizes = [new() { |Width = 1 }]; sizes[0].|Width = 2;
} }",
        &[
            side, area, side, side, side, "Pair(int |Left", "Shape |Right", area, side, "Shape |Outer", area, "Shape |Right",
            // The last name of a value in `new { pair.Left }` is a property of it too.
            area, area, area, "a.cs:1:31 Left and a.cs:5:33 Left", "new { |Side", "pair.|Left }", "(int |Width",
            "a.cs:5:103 Item2", area, "Shape |Shape) both", area, width, width,
        ],
    );
}

/// The members that a call can mean, and the parameters that its labels name.
#[test]
fn a_call_runs_the_method_that_its_arguments_fit() {
    let text = "using System; using System.Collections.Generic;
class Base { public void Go(int size) { } public void Go(long size, int by) { } public virtual void Set(string text) { } }
class Box : Base { public void Go(string name) { } public void Go(string name, params int[] all) { } public void Go(bool isIt, int most = 1) { }
  public void Go(out int found) { found = 1; } public override void Set(string text) { } public void Set(object any) { } public Action<int> Run; public void Take(Func<Box, int> of) { } }
class Decoy { public void Go(int size) { } public void Go(string name) { } public void Set(string text) { } }
class User { void All(Box box, Base plain, object any, List<string> names) {
box.|Go(1); box.|Go(\"a\"); box.|Go(\"a\", 1, 2); box.|Go(true); box.|Go(true, |most: 2); box.|Go(1L, 2); box.|Go(|isIt: true); box.|Go(out var found); found.ToString();
box.|Set(\"a\"); box.|Set(1); plain.|Set(\"a\"); box.|Run(1); box.|Take(it => it.|Go(1)); box.|Go(names[0]); box.|Go(any.ToString());
} }";
    let (one, text_only, many, most) = (
        "Base { public void |Go(int",
        "Box : Base { public void |Go(string name)",
        "{ } public void |Go(string name, params",
        "{ } public void |Go(bool",
    );
    check_members(
        &[],
        text,
        &[
            one,
            text_only,
            many,
            most,
            most,
            "int |most = 1",
            "public void |Go(long",
            most,
            "bool |isIt",
            "public void |Go(out",
            // An `override` counts for the type whose method it replaces, so the other one is nearer.
            "public void |Set(object",
            "public void |Set(object",
            "virtual void |Set(string",
            "Action<int> |Run",
            "public void |Take",
            one,
            text_only,
            text_only,
        ],
    );
    // The method of the nearest type counts, even if the one above it fits better.
    let near = "class Up { public void Go(string size) { } } class Low : Up { public void Go(object size) { } void All() { |Go(\"a\"); base.|Go(\"a\"); } }";
    check_members(&[], near, &["Low : Up { public void |Go(object", "Up { public void |Go(string"]);
    // Nobody looks up which numbers can stand for others.
    let numbers = "class Sum { int Add(int one) => 1; double Add(double one) => 1; void Put(string one) { } void Put(long one) { } void All(short least) { |Add(1); |Add(least); |Put(1); } }";
    let both = "one of a.cs:1:17 Add + a.cs:1:43 Add";
    assert_eq!(meant(&[], numbers), ["a.cs:1:17 Add", both, "a.cs:1:95 Put"]);
    // An argument of a type that nobody knows leaves both open.
    let open = "class Box { void Go(int size) { } void Go(string name) { } void All(Missing it) { |Go(it.Size); |Go(it, 1); } }";
    let both = "one of a.cs:1:18 Go + a.cs:1:40 Go".to_string();
    assert_eq!(meant(&[], open), [both.clone(), both]);
}

#[test]
fn what_runs_a_constructor_names_its_parameters() {
    let text = "class Rule { public Rule(int id) : this(id, |other: 1, |size: 2) { } public Rule(int id, int other, int size) { } }
class Small : Rule { public Small(int id) : base(id, |other: 1, |size: 3) { } void Go() { new Rule(1, |size: 2, |other: 1); new Decoy(|size: 1, |other: 2); } }
record Pair(int Left); record Triple(int Right) : Pair(|Left: |Right); record Held<T>(T It) { Held<int> Go() => new Held<int>(|It: 1); }
class Decoy { public Decoy(int other, int size) { } }";
    let (other, size) = ("int id, int |other", "int other, int |size");
    let expected = [
        other,
        size,
        other,
        size,
        size,
        other,
        "Decoy(int other, int |size",
        "Decoy(int |other",
        "Pair(int |Left",
        "Triple(int |Right",
        "Held<T>(T |It",
    ];
    check_members(&[], text, &expected);
    // A record that writes the property itself gets no other one. A name between brackets is not read before its value.
    let own = "record Pair(int Left, int Right) { public int Left { get; } = |Left; int Sum() => |Left + |Right; }
class User { void Go(Pair pair) { pair.|Left.ToString(); var both = (First: pair.|Left, Second: pair.|Right); both.|Second.ToString(); both.|First.ToString(); } }";
    let property = "{ public int |Left";
    let expected = [
        "Pair(int |Left",
        property,
        "int Left, int |Right",
        property,
        property,
        "int Left, int |Right",
        "pair.Left, |Second",
        "both = (|First",
    ];
    check_members(&[], own, &expected);
}

/// A function that takes the value before the dot, of the nearest namespace that has one for it.
#[test]
fn a_function_of_the_project_extends_values() {
    let kit = "using System; using System.Collections.Generic; namespace Kit;
public class Shape { public string Say() => null; } public class Round : Shape { } public enum Color { Red }
public static class Words { public static string Say<T>(this T it) where T : struct, Enum => null; public static string Say<T>(this IEnumerable<T> all) => null;
  public static string Say(this Shape shape, int times) => null; public static int Twice(this int by) => by; public static int Twice(this string text) => 1;
  public static T Same<T>(this T it) where T : Shape => it; public static Round Wide(this Shape shape) => null; public static void Lost(string plain) { } }
";
    // Nothing but a call or a value that fits can mean one.
    let days = "static class More { public static int Days(this int by) => by; } class User { void Go(TimeSpan it, int count) { it.|Days.ToString(); Func<int> days = count.|Days; } }";
    assert_eq!(meant(&[], days), ["External", "Unresolved(Unsupported)"]);
    let decoy = "namespace Other; public static class Words { public static string Say(this Kit.Shape shape, int times) => null; public static int Twice(this int by) => 2; }\n";
    let files = [("kit.cs", kit), ("other.cs", decoy)];
    let text = "using System.Collections.Generic; using Kit; namespace App; class User { void Go(Shape shape, Round round, List<string>? names, Color? color, int count) {
names?.|Say(); Color.Red.|Say(); shape.|Say(); shape.|Say(1); round.|Say(2); count.|Twice(); \"a\".|Twice(); round.|Same().|Wide().|Say(1); Words.|Twice(1); 1.|Twice(); shape.|Lost();
} }";
    let (times, twice) = ("string |Say(this Shape", "int |Twice(this int by) => by");
    check_members(
        &files,
        text,
        &[
            "string |Say<T>(this IEnumerable",
            "string |Say<T>(this T it) where T : struct",
            "public string |Say() =>",
            times,
            times,
            twice,
            "int |Twice(this string",
            "T |Same<T>",
            "Round |Wide",
            times,
            twice,
            twice,
            "External",
        ],
    );
    // A `using` nearer to the call comes first, and the namespace itself before that.
    let nearer = "using Kit; namespace App { using Other; class User { void Go(int count) { count.|Twice(); } } } namespace Kit { class User { void Go(int count) { count.|Twice(); } } }";
    check_members(&files, nearer, &["int |Twice(this int by) => 2", twice]);
}

/// Nobody here sees what a type of a package has, nor what a tool writes into a partial type.
#[test]
fn a_package_leaves_a_doubt_where_it_can_have_the_member() {
    // The one of the project certainly fits. What nobody declares belongs to the package.
    let base = "class Page : Missing { int size; void Show(string text) { } void Go(int at) { |Show(\"a\"); |Show(at); |size = 1; this.|Render(); |Render(); base.|Show(1); } }";
    check_members(&[], base, &["void |Show(string", "External", "int |size", "External", "External", "External"]);
    // Something of a class around could be hidden, but no type whose member the code asks for.
    let around = "class Box { public int Length; } enum Kind { One } class Outer { Box Message; class Inner : Missing { int Go() => |Message.Length; Kind Which() => |Kind.One; } }";
    assert_eq!(meant(&[], around), ["one of a.cs:1:70 Message", "a.cs:1:39 Kind"]);
    let part = "partial class Page { void Go() { |Render(); this.|Render(); new Page().|Size = 1; ToString(); } } class Whole { void Go() { this.|Render(); } }";
    let open = "Unresolved(NoSuchMember)";
    assert_eq!(meant(&[], part), [open, open, open, "External"]);
    // A value of an unknown type can have a method of the name itself.
    let added = "static class More { public static int Twice(this string text) => 1; public static int Twice(this Missing it) => 1; } class User { void Go(Missing it, string text) { it.|Twice(); it.Name.|Twice(); text.|Twice(); } }";
    assert_eq!(meant(&[], added), ["a.cs:1:87 Twice", "one of a.cs:1:39 Twice + a.cs:1:87 Twice", "a.cs:1:39 Twice"]);
    // A type of a package can only hand back what it was given.
    let sizes = "class Rule { public int Size; } class Use { void Go(Missing it, Missing<Rule> all) { it.Rules[0].Size = 1; all.Rules[0].Size = 1; } }";
    assert_eq!(
        listed(&[], sizes, "int |Size"),
        [at("a.cs", sizes, "all.Rules[0].|Size")].map(|at| format!("OpenUse(UnknownReceiver) {at}"))
    );
}

/// Members change with the types that hold them, wherever these stand.
#[test]
fn an_edit_elsewhere_changes_what_members_mean() {
    let text = "using Kit; namespace App; class User { Square square; Shelf<Square> shelf; void Go() {
  square.Area = 1; shelf.First.Area = 2; square.Draw(1); square.Grow(); square.Draw(size: 2); Take(at => at.Area); } void Take(System.Func<Square, int> of) { } }\n";
    let files = [
        ("a.cs", text),
        ("shape.cs", "namespace Kit; public class Shape { public int Area; public void Draw(int size) { } }\n"),
        ("square.cs", "namespace Kit; public class Square : Shape { }\n"),
        ("shelf.cs", "namespace Kit; public class Shelf<T> { public T First; }\n"),
    ];
    let steps: [(&str, Option<&str>); 9] = [
        ("shape.cs", Some("namespace Kit; public class Shape { public long Area; public void Draw(int size) { } }\n")),
        ("square.cs", Some("namespace Kit; public class Square : Shape { public int Area; }\n")),
        (
            "more.cs",
            Some("namespace Kit; public static class More { public static void Grow(this Shape shape) { } }\n"),
        ),
        (
            "more.cs",
            Some("namespace App; public static class More { public static void Grow(this Kit.Square square) { } }\n"),
        ),
        ("square.cs", Some("namespace Kit; public class Square : Missing { public void Draw(long size) { } }\n")),
        ("shelf.cs", Some("namespace Kit; public class Shelf<T> { public Shape First; }\n")),
        ("shape.cs", None),
        ("square.cs", Some("namespace Kit; public partial class Square { }\n")),
        (
            "part.cs",
            Some("namespace Kit; public partial class Square { public int Area; public void Draw(int size) { } }\n"),
        ),
    ];
    let mut project = Fixture::new(&files);
    everything(&project.now());
    for (path, text) in steps {
        project.edit(path, text);
        assert_eq!(everything(&project.now()), everything(&project.fresh()), "after {path}: {text:?}");
    }
}

/// The language says what operators, ranges and the everyday members of texts, numbers and dates give.
#[test]
fn values_of_the_platform_have_known_types() {
    let kit = "static class More { public static string Say(this string it) => it; public static string Say(this int it) => null; public static string Say(this decimal it) => null;
  public static string Say(this DateTime it) => null; public static string Say(this char it) => null; public static string Say(this string[] it) => null; public static string Say(this Color it) => null; public static string Say(this double it) => null; }
enum Color { Red, Blue }
";
    let text = "using System; class User { void Go(string name, string[] names, Range part, DateTime day, decimal price, int count, Color color, char[] marks) {
name[0].|Say(); name[1..].|Say(); name[part].|Say(); names[0].|Say(); names[..^1].|Say(); names[^1].|Say(); names[count].|Say(); var few = 1..3; names[few].|Say();
name.Trim().ToLower().|Say(); name.Split(' ').|Say(); string.Join(\",\", names).|Say(); name.Length.|Say(); name.IndexOf('a').|Say(); DateTime.Now.AddDays(1).|Say(); day.Year.|Say(); string.Empty.|Say();
(name + \" \").|Say(); marks[0].|Say(); (price > 1 ? price : 1.5m).|Say(); 1.5.|Say();
Enum.Parse<Color>(name).|Say(); Enum.GetValues<Color>()[0].|Say(); Enum.GetName(color).|Say();
} }";
    let [text_, whole, exact, date, letter, many, color, real] = [
        "this string it",
        "this int it",
        "this decimal it",
        "this DateTime it",
        "this char it",
        "this string[] it",
        "this Color it",
        "this double it",
    ]
    .map(|it| format!("string |Say({it}"));
    let expected: [&str; 23] = [
        &letter, &text_, &text_, &text_, &many, &text_, &text_, &many, &text_, &many, &text_, &whole, &whole, &date,
        &whole, &text_, &text_, &letter, &exact, &real, &color, &color, &text_,
    ];
    check_members(&[("kit.cs", kit)], text, &expected);
}

/// Which arguments cannot stand for a parameter is certain where the project says nothing about converting them.
#[test]
fn a_value_only_stands_for_what_it_is() {
    let kit = "class Shape { } class Round : Shape { } enum Color { Red }
interface IShow { } class Card : IShow { } delegate int Pick(int one, int two);
";
    let text = "using System; class User { void Show(Shape it) { } void Show(string it) { } void Show(Color it) { } void Show(int[] it) { }
void Put(IShow it) { } void Put(Shape it) { } void Put(Action it) { } void Put(int[] it) { } void Run(Func<int, int> of) { } void Run(Func<int, int, int> of) { } void Run(string of) { } void Do(Pick of) { } void Do(Action of) { }
void Go(Round round, Card card, object any) {
|Show(round); |Show(Color.Red); |Show(\"a\"); |Show(new int[1]); |Put(card); |Put(round); |Run(it => it); |Run((one, two) => one); |Do((one, two) => one); |Do(() => { }); |Do(delegate { });
} }";
    let (many, one) = ("Func<int, int, int> of", "Func<int, int> of");
    let of = |name: &str, takes: &str| format!("void |{name}({takes}");
    let expected = [
        of("Show", "Shape"),
        of("Show", "Color"),
        of("Show", "string"),
        of("Show", "int[]"),
        of("Put", "IShow"),
        of("Put", "Shape"),
        of("Run", one),
        of("Run", many),
        of("Do", "Pick"),
        of("Do", "Action"),
    ];
    let place = |quote: &String| at("a.cs", text, quote);
    let both = |one: &str, other: &str| format!("one of {} + {}", place(&of("Do", one)), place(&of("Do", other)));
    let expected: Vec<_> = expected.iter().map(place).chain([both("Pick", "Action")]).collect();
    assert_eq!(meant(&[("kit.cs", kit)], text), expected);
    // Where some type says how to convert its values, only the exact type is certain.
    let money = ("money.cs", "class Money { public static implicit operator Money(int amount) => null; }");
    let converted = meant(&[("kit.cs", kit), money], text);
    assert!(converted[0].starts_with("one of"), "{converted:?}");
    assert_eq!(converted[1..4], expected[1..4]);
}

/// Each overload has its own uses, and none is a doubt about another one. That goes for no word that another build reads.
#[test]
fn a_list_belongs_to_one_overload() {
    let text = "class Box { void Go(int size) { Go(\"a\"); } void Go(string name) { Go(1); Go(1, 2); } void Go(int one, int two) { } }";
    let uses = |quote: &str, at_: &str| assert_eq!(listed(&[], text, quote), [at("a.cs", text, at_)], "{quote}");
    uses("void |Go(int size)", "|Go(1);");
    uses("void |Go(string", "|Go(\"a\")");
    uses("void |Go(int one", "|Go(1, 2)");
    let other = [(
        "b.cs",
        "class Lid {\n#if DEBUG\n void Run(long size, long wide) { size = 1; it.Wide = 1; Run(wide: 1); }\n#endif\n}\n",
    )];
    let own = "class Box { public int Size; public int Wide; void Go(int size, int wide) { } }";
    let is_open = |quote: &str| listed(&other, own, quote).iter().any(|line| line.contains("b.cs"));
    assert_eq!(["int |Size", "int |Wide", "(int |size", "int |wide)"].map(is_open), [false, true, false, true]);
    // The first value of a property sees no other one.
    let color = "class Page { public Color Color { get; set; } = Color.|Red; public Missing Missing { get; } = |Missing.All; } enum Color { Red }";
    check_members(&[], color, &["enum Color { |Red", "External"]);
}

const BOXES: (&str, &str) = (
    "boxes.cs",
    "using System; using System.Collections.Generic; using System.Threading.Tasks;
public class Box { public int Size; public Box Inner; public string Name; public Task<Box> Load() => null; public Box Next() => null; }
public class Lid { public int Size; public Lid Inner; public string Name; public Task<Lid> Load() => null; public Lid Next() => null; }
public delegate Lid Make(int size, Box from);",
);
const SIZE: &str = "boxes.cs:2:31 Size";
const LID_SIZE: &str = "boxes.cs:3:31 Size";

/// The grammar puts whatever stands before `box?.Size` into the value that the question mark belongs to.
#[test]
fn a_question_mark_belongs_to_the_last_value() {
    let user = "class User { async void Go(Box box, Lid lid, object any) {
int one = lid.Size + box?.|Size; bool two = lid.Size == box?.|Size && lid.|Size > 1; var held = lid ?? lid?.Inner; held.|Size = 1;
var next = await box?.Load(); next.|Size = 1; if (!lid?.Name.Equals(box?.|Name) ?? true) { } var cast = (Box)any?.ToString(); cast.|Size = 1;
int all = lid.Size * 2 + box?.Inner?.Next().|Size - 1; if (any is |Box && lid?.|Size > 1) { } } }";
    let name = "boxes.cs:2:69 Name";
    let expected = [SIZE, SIZE, LID_SIZE, LID_SIZE, SIZE, name, SIZE, SIZE, "boxes.cs:2:14 Box", LID_SIZE];
    assert_eq!(meant(&[BOXES], user), expected);
}

/// The last name of a value is the name of the part that it becomes.
#[test]
fn a_part_of_a_tuple_takes_the_name_of_its_value() {
    let user = "class User { void Go(Box box, Lid lid) { var pair = (box, lid.Inner, Held: lid); pair.box.|Size = 1; pair.Inner.|Size = 1;
pair.Held.|Size = 1; pair.Item1.|Size = 1; pair.Item2.|Size = 1; pair.|Name = null; } }";
    let expected = [SIZE, LID_SIZE, LID_SIZE, SIZE, LID_SIZE, "External"];
    assert_eq!(meant(&[BOXES], user), expected);
}

/// Behind `into`, only its variable is left. A query gives a sequence of what it selects.
#[test]
fn a_query_hands_on_what_it_selects() {
    let user = "using System.Linq; class User { void Go(Box[] all, List<Lid> lids) {
var some = from box in all join lid in lids on box.|Name equals lid.|Name into held from lid in held select (|lid, box.|Inner);
some.First().Inner.|Size = 1; var named = from lid in lids group lid by lid.Name into each select each.First(); named.Last().|Size = 1; } }";
    let expected =
        ["boxes.cs:2:69 Name", "boxes.cs:3:69 Name", "a.cs:2:88 lid and a.cs:2:108 lid and a.cs:2:108 Item1"];
    let found = meant(&[BOXES], user);
    assert_eq!(found[..3], expected);
    assert_eq!(found[4..], [SIZE, LID_SIZE]);
}

/// What a call gives back can follow from a function literal, and what that one takes from the other arguments.
#[test]
fn a_function_literal_says_what_a_type_parameter_is() {
    let user = "class User { static T Run<T>(Func<T> how) => how(); static R With<T, R>(T it, Func<T, R> how, R other = default) => how(it);
static async Task<T> Try<T>(Func<Task<T>> how, int most) => await how(); static T Both<T>(T one, Func<T> other) => one;
async void Go(Box box, Lid lid, Make make) { Run(() => box).|Size = 1; With(lid, it => it.|Inner).|Size = 1; With(how: it => it.|Inner, it: box).|Size = 1;
(await Try(async () => await lid.Load(), most: 2)).|Size = 1; Both(lid, () => box).|Size = 1; make(from: box, |size: 2).|Size = 1; } }";
    let (inner, lid_inner) = ("boxes.cs:2:48 Inner", "boxes.cs:3:48 Inner");
    let open = "Unresolved(UnknownReceiver)";
    let expected = [SIZE, lid_inner, LID_SIZE, inner, SIZE, LID_SIZE, open, "boxes.cs:4:30 size", LID_SIZE];
    assert_eq!(meant(&[BOXES], user), expected);
}

/// A pattern names a type or a constant. A property with the name of its type is neither.
#[test]
fn a_pattern_names_no_property() {
    let user = "class User { Box Box { get; } const int Most = 1; const Lid None = null; bool Go(object any, int size) {
if (any is |Box) return true; if (any is not |Box && size is |Most) return true; return any is |None && any is int or |Lid && Go(|Box, 1); } }";
    let (ty, lid) = ("boxes.cs:2:14 Box", "boxes.cs:3:14 Lid");
    assert_eq!(meant(&[BOXES], user), [ty, ty, "a.cs:1:41 Most", "a.cs:1:61 None", lid, "a.cs:1:18 Box"]);
}

/// A record makes a property for its parameter, unless a type above it has the same one.
#[test]
fn a_record_shares_a_property_with_the_one_above() {
    let user = "record Row(int Size, Box Held); record Wide(int Size, Lid Held) : Row(|Size, null) { int Sum => |Size; }
abstract class Up { public abstract int Most { get; } } class Low : Up { public override int Most => 1; }
class User { void Go(Wide wide, Low low, Up up) { wide.|Size = 1; wide.|Held = null; var one = low.|Most; one = up.|Most; } }";
    let size = "a.cs:1:16 Size";
    let expected = ["a.cs:1:49 Size", size, size, "a.cs:1:59 Held", "a.cs:2:94 Most", "a.cs:2:41 Most"];
    assert_eq!(meant(&[BOXES], user), expected);
}

/// The grammar takes the parts of a pattern for a tuple, which would have a member for each name in it.
#[test]
fn a_pattern_takes_a_value_apart() {
    let user = "enum Kind { Low, High } class User { int Go(Kind kind, Box box) => (kind, box) switch {
(Kind.|Low, var one) => one.|Size, (Missing.|High, { } two) => two.|Size, (Kind.High, |Lid) or (_, null) => 1 }; }";
    let expected = ["a.cs:1:13 Low", SIZE, "External", SIZE, "boxes.cs:3:14 Lid"];
    assert_eq!(meant(&[BOXES], user), expected);
}

/// `N2` in a hole says how a number is written.
#[test]
fn a_format_is_no_name() {
    let user =
        "class User { const int N2 = 1; string Go(int size) => $\"{size:N2} {size,5:N2} {N2:N2}\" + $@\"{size:N2}\"; }";
    assert_eq!(listed(&[], user, "int |N2"), ["a.cs:1:80 N2"]);
}

/// `using static` brings what a type declares itself, and nothing from a type above it.
#[test]
fn a_static_using_stops_at_the_type() {
    let more = "namespace Kit; public class Base { public static int Far; } public class Tools : Base, IDisposable { public static int Near; public class Part { } }";
    let user = "using static Kit.Tools; class User { int Go(|Part part) => |Near + |Far; }";
    assert_eq!(meant(&[("more.cs", more)], user), ["more.cs:1:139 Part", "more.cs:1:120 Near", "External"]);
}

/// A text has methods of its own, and those of a type from a package are unknown.
#[test]
fn a_method_of_the_platform_comes_before_a_function_of_the_project() {
    let more = "namespace Kit; static class More { public static string Normalize(this string it) => it; public static string Shout(this string it) => it; public static IServices AddShop(this IServices it) => it; }";
    let user = "using Kit; class User { void Go(string text, string? other, IServices services) { text.|Normalize(); other?.|Normalize(); other?.|Shout(); services.|AddShop(); } }";
    let hidden = "one of more.cs:1:57 Normalize";
    let expected = [hidden, hidden, "more.cs:1:111 Shout", "more.cs:1:164 AddShop"];
    assert_eq!(meant(&[("more.cs", more)], user), expected);
}

/// The functions of such a block are read. A property in it makes the grammar end the types around it too early, so nothing
/// behind it is where it seems to be.
#[test]
fn a_block_of_extensions_leaves_only_its_properties_open() {
    let more = "namespace Kit { public static class More { extension(Box box) { public int Double => 2; public int Grow(int by) => by; } } public class Late { } }";
    let user = "using Kit; class User { |Late late; void Go(Box box) { box.|Grow(1); box.|Size = 1; box.|Double = 2; box.|Gone(); } }";
    let lost = "Unresolved(Unsupported)";
    let expected = ["more.cs:1:137 Late", "more.cs:1:100 Grow", SIZE, lost, "External"];
    assert_eq!(meant(&[BOXES, ("more.cs", more)], user), expected);
}

/// Documentation can name a constructor and what has no name.
#[test]
fn documentation_names_constructors_and_operators() {
    let user =
        "/// <see cref=\"Case.|Case(|Lid)\"/> <see cref=\"operator +(|Pack{int}, |Box)\"/> <see cref=\"this[|Lid]\"/>
class Case { public Case() { } public Case(Lid lid) { } } class Pack<T> { }";
    // Whoever renames the type looks for its own name there, and whoever lists a constructor for that of all constructors.
    let expected = [
        "a.cs:2:39 Case and a.cs:2:39 Case",
        "boxes.cs:3:14 Lid",
        "a.cs:2:65 Pack",
        "boxes.cs:2:14 Box",
        "boxes.cs:3:14 Lid",
    ];
    assert_eq!(meant(&[BOXES], user), expected);
}

/// A query calls `Select` and the like, and only for a collection everybody knows what they give.
#[test]
fn a_query_over_a_type_of_the_project_can_give_anything() {
    let quote = "class Quote { public int Fee; public Quote Select(System.Func<int, int> made) => this; }";
    let user = "using System.Collections.Generic; class Use { void Go(Quote quote, List<Quote> all, dynamic any) {
(from fee in quote select fee).|Fee(); (from each in all select each.Fee).|Fee(); (from each in any select 1).|Fee();
} }";
    let open = "Unresolved(UnknownReceiver)";
    assert_eq!(meant(&[("quote.cs", quote)], user), [open, "External", open]);
}

/// What a clause declares stays in it. The first source and what is joined belong to the code around, and `into` hides all
/// that stands before it.
#[test]
fn a_clause_of_a_query_keeps_its_variables() {
    let user = "using System.Linq; class User { int size; int all; int[] Make(out int made) { made = 1; return null; }
int First() { var q = from a in Make(out var |size) select a + |size; return |size; }
int Second(int[] xs) { var q = from a in xs from b in Make(out var |size) select b + |size; return |size; }
int Third(int[] xs) { var q = from a in xs where Make(out var size).Length > |size select |size; return 1; }
int Join(int[] xs) { var q = from a in xs join all in xs on |all equals |all select |all; return |all; }
int Into(int[] xs) { var q = from all in xs select |all into next select next + |all; return 1; } }";
    let (size, all) = ("a.cs:1:37 size", "a.cs:1:47 all");
    let (first, second, third) = ("a.cs:2:46 size", "a.cs:3:68 size", "a.cs:4:63 size");
    let (joined, before) = ("a.cs:5:48 all", "a.cs:6:35 all");
    let expected =
        [first, first, first, second, size, size, third, size, all, joined, joined, all, before, all].map(String::from);
    assert_eq!(meant(&[], user), expected);
}

/// `_` is a name, except where a value is taken apart and where a function literal has several.
#[test]
fn an_underscore_only_sometimes_names_something() {
    let user = "using System; record Pair(int A, int B); class User { int _;
int One(object any) => any is Pair(var _, var b) ? |_ + b : 0;
int Two() { (int _, int b) = (1, 2); return |_ + b; }
void Three() { Func<int, int, int> f = (_, _) => |_; Func<int, int, int> g = (_, b) => |_ + |b; Func<int, int> h = _ => |_; }
int Four(out int made) { Four(out var _); Four(out int _); foreach (var _ in new[] { 1 }) { made = |_; } made = 1; return |_; } }";
    let field = "a.cs:1:59 _";
    let expected =
        [field, field, field, "a.cs:4:78 _", "a.cs:4:81 b", "a.cs:4:113 _", "a.cs:5:73 _", field].map(String::from);
    assert_eq!(meant(&[], user), expected);
}

/// Whatever stands beside the parameters of a type: a field of a record, a variable in a first value, another part.
#[test]
fn the_parameters_of_a_type_leave_room_for_others() {
    let own = "record Own(string Name) { public string Name = |Name; } class User { string Go(Own own) => own.|Name; }";
    assert_eq!(meant(&[], own), ["a.cs:1:19 Name", "a.cs:1:41 Name"]);
    let first = "record Row(int Size) { int F = int.TryParse(\"1\", out var Size) ? |Size : 0; int G = |Size; }";
    assert_eq!(meant(&[], first), ["a.cs:1:58 Size", "a.cs:1:16 Size"]);
    let two = "partial class Two(int size) { int A() => |size; } partial class Two { int size; }";
    assert_eq!(meant(&[], two), ["a.cs:1:74 size"]);
    let head = ("head.cs", "partial class Box(int width) { int A() => width; }");
    let part = "partial class Box { int B() => |width; } class Low : Box { int C() => |width; }";
    assert_eq!(meant(&[head], part), ["head.cs:1:23 width", "Unresolved(NoSuchMember)"]);
    let now = Fixture::new(&[head, ("a.cs", &part.replace('|', ""))]).now();
    assert_eq!(uses_of(&now, "head.cs", head.1, "int |width", Purpose::Read).len(), 3);
}

/// A name that something nearer has as well, which cannot be meant there.
#[test]
fn only_what_a_place_allows_is_meant() {
    let util =
        ("util.cs", "class Util { protected internal static int Near() => 1; protected static int Far() => 1; }");
    assert_eq!(
        meant(&[util], "using static Util; class User { int R() => |Near() + |Far(); }"),
        ["util.cs:1:44 Near", "External"]
    );
    let kits = ("kits.cs", "namespace Local.X { class Target { } } namespace Real { class Target { } }");
    let user = "using X = Real; namespace Local { class User { |X.|Target one; |X::|Target two; } }";
    let expected = ["kits.cs:1:17 X", "kits.cs:1:27 Target", "a.cs:1:7 X", "kits.cs:1:63 Target"];
    assert_eq!(meant(&[kits], user), expected);
    let run =
        "interface IRun { static abstract void Run(); } class User { void Go<@T>() where @T : IRun { T.|Run(); T.|Gone(); } }";
    assert_eq!(meant(&[], run), ["a.cs:1:39 Run", "Unresolved(NoSuchMember)"]);
    // No pattern asks for a method.
    let tested = "class Base { protected void A() { } } class User : Base { bool Go(object any) => any is |A; }";
    assert_eq!(meant(&[], tested), ["Unresolved(Unsupported)"]);
    // The compiler does not see the mark between the letters.
    let label = "class User { int Echo(int item) => item; int Go() => |Echo(|it\u{200c}em: 1); }";
    assert_eq!(meant(&[], label), ["a.cs:1:18 Echo", "a.cs:1:27 item"]);
    let color = "enum Color { Red } class User { string Go(Color Color) => |Color.ToString() + |Color.Red + |Color.Equals(1); }";
    assert_eq!(meant(&[], color)[..2], ["a.cs:1:49 Color", "a.cs:1:6 Color"]);
}

#[test]
fn overloads_are_filtered_by_access_before_arguments() {
    let lib = "public class Quote { internal int Fee(int x) => 1; public int Fee(long x) => 2; }";
    let caller = "class Caller { int Read() => new Quote().Fee(4); }";
    let files = [("lib/.csproj", ""), ("lib/Quote.cs", lib), ("app/.csproj", ""), ("app/Caller.cs", caller)];
    // Another project does not see the internal one, unless the first one lets it in.
    let both = "one of lib/Quote.cs:1:35 Fee + lib/Quote.cs:1:63 Fee";
    assert_eq!(ask(&Fixture::new(&files).now(), "app/Caller.cs", caller, ".|Fee(4)"), [both]);
    let own = [("Quote.cs", lib), ("Caller.cs", caller)];
    assert_eq!(ask(&Fixture::new(&own).now(), "Caller.cs", caller, ".|Fee(4)"), ["Quote.cs:1:35 Fee"]);
    check_members(
        &[("quote.cs", "class Quote { protected int Fee(int x) => 1; public int Fee(long x) => 2; }")],
        "class Derived : Quote { int Read() => base.|Fee(4) + new Quote().|Fee(4) + new Derived().|Fee(4); }",
        &["protected int |Fee", "public int |Fee", "protected int |Fee"],
    );
}

/// A base from a package can have a name that a type of the project has as well. What stands behind the dot tells the two
/// apart, if the type is known in full.
#[test]
fn a_base_has_the_name_of_a_type_too() {
    let types =
        ("types.cs", "class User { public static User Empty; } partial class Order { } class Shop : Missing { }");
    let user = "class All : Microsoft.ControllerBase { object A() => |User.Identity; object B() => |User.Empty; object C() => |Order.Any; object D() => |Shop.Any; }
class Plain { object A() => |User.Empty; }";
    let (known, open) = ("types.cs:1:7 User", |at: &str| format!("one of types.cs:{at}"));
    let expected = ["External".into(), known.into(), open("1:56 Order"), open("1:72 Shop"), known.into()];
    assert_eq!(meant(&[types], user), expected);
}

/// An attribute can have the name of an alias, also where a member is called the same.
#[test]
fn an_attribute_can_be_an_alias() {
    let kit = (
        "kit.cs",
        "namespace Kit { public class MarkAttribute : System.Attribute { public int Size; } public class B { } }",
    );
    let user = "using B = Kit.MarkAttribute; class User { dynamic B; [|B(|Size = 1)] void Go(dynamic B) { } [|Mark] void Other() { } }";
    assert_eq!(meant(&[kit], user), ["a.cs:1:7 B", "kit.cs:1:76 Size", "External and External"]);
}

/// Somebody changed a method, and its callers did not follow yet. They mean it as long as nothing else can be meant.
#[test]
fn a_call_that_fits_nothing_means_the_only_method() {
    let user = "class Box { public Box(int size) { } public static void Fill(int by, int most) { } public void Two(int by) { } public void Two(string by) { } public void One(int by) { } }
class User { void Go(Box box) { Box.|Fill(1); new |Box(); box.|One(); box.|Two(); } }";
    let two = "one of a.cs:1:96 Two + a.cs:1:124 Two";
    let expected = ["a.cs:1:57 Fill", "a.cs:1:7 Box", "a.cs:1:155 One", two];
    assert_eq!(meant(&[], user), expected);
    assert_eq!(meant(&[], &format!("using System.Linq; {user}"))[2], "a.cs:1:174 One");
    // A package can have a function for any value.
    assert_eq!(meant(&[], &format!("using Some.Package; {user}"))[2], "one of a.cs:1:175 One");
}

/// A `using` inside of a namespace comes before the namespaces around it. What the platform has there is known, and a package
/// can have anything.
#[test]
fn a_using_inside_of_a_namespace_comes_first() {
    let kit = ("kit.cs", "namespace Kit { public enum Level { High } public class Version { } }");
    let user = |using: &str| {
        format!("namespace Kit.Inner {{ using {using}; class User {{ |Level one; |Version two; public Level Level {{ get; }} = |Level.|High; }} }}")
    };
    let known = meant(&[kit], &user("System"));
    assert_eq!(known, ["kit.cs:1:29 Level", "one of kit.cs:1:57 Version", "kit.cs:1:29 Level", "kit.cs:1:37 High"]);
    let open = meant(&[kit], &user("Some.Package"));
    assert_eq!(open[..2], ["one of kit.cs:1:29 Level", "one of kit.cs:1:57 Version"]);
    assert!(open[2..].iter().all(|each| each != "External"), "{open:?}");
}

/// A tuple gets the name of what stands in it, which says nothing about the name itself.
#[test]
fn a_member_of_an_unknown_value_in_a_tuple_is_open() {
    let now = Fixture::new(&[("a.cs", "class User { object Go(Missing.Box box) => (box.Size, 1); int Size; }")]).now();
    let answer = definition(&now, now.listed()[0], 1, 49);
    assert!(matches!(answer, Answer::External | Answer::Open(_)), "{answer:?}");
}

/// `Find(it => it.Size)` of a class that somebody extends for one type, as every repository has it.
#[test]
fn a_function_literal_sees_through_generic_classes() {
    let user = "using System; using System.Linq.Expressions; class Pair<A, B> { public A One; public B Two; }
class Shelf<T> { public T Find(Expression<Func<T, bool>> of) => default; public Pair<T, R> Both<R>(Expression<Func<T, R>> of) => null; }
class Boxes : Shelf<Box> { }
class User { void Go(Boxes boxes, Shelf<Lid> lids) { boxes.Find(it => it.|Size == 1).|Size = 1; lids.Find(it => it.|Size == 1);
boxes.Both(it => it.Inner).Two.|Size = 1; var made = new Shelf<Pair<Lid, Box>>(); made.|Find(it => it.Two.|Size == 1); } }";
    let expected = [SIZE, SIZE, LID_SIZE, SIZE, "a.cs:2:27 Find", SIZE];
    assert_eq!(meant(&[BOXES], user), expected);
}

/// The only method of a name does not run if it takes something else, and then a function for such values can.
#[test]
fn a_function_for_a_value_counts_where_no_method_fits() {
    let user = "interface IRule<T> { void Check(IRule<T> other); } interface ITop<T> : IRule<T> { } class Mode { } class Rules : ITop<Box> { public void Check(IRule<Box> other) { } public void Run(Missing how) { } }
static class More { public static void Check<T>(this IRule<T> rule, Mode mode) { } public static void Run(this Rules rules, Mode mode) { } public static T First<T>(this IRule<T> rule) => default; }
class User { void Go(Rules rules, ITop<Lid> top, Mode mode) { rules.|Check(mode); rules.|Check(rules); rules.|Run(mode); rules.|Run(Missing.Get()); top.|First().|Size = 1; rules.|First().|Size = 1; } }";
    let expected = [
        "a.cs:2:40 Check",
        "a.cs:1:138 Check",
        "a.cs:2:103 Run",
        "Unresolved(Unsupported)",
        "a.cs:2:156 First",
        LID_SIZE,
        "a.cs:2:156 First",
        SIZE,
    ];
    assert_eq!(meant(&[BOXES], user), expected);
}

/// The grammar takes such a call for two comparisons.
#[test]
fn a_cast_can_stand_before_a_generic_call() {
    let user = "class Kit { public static object Get<T>(int size) => null; public static object Get<T>(string name, Box box) => null; }
class User { Box box; static object Make<T>(T of) => of; void Go() { var one = (Box)Kit.|Get<|Box>(1); var two = (Lid)Kit.|Get<|Lid>(\"a\", |box);
one.|Size = two.|Size; var three = (|Lid)|Make<|Lid>(two.|Inner); bool less = one.|Size < two.|Size && two.|Size > (one.|Size); } }";
    let (of_box, of_lid, size, lid_size) =
        ("class |Box", "class |Lid", "Box { public int |Size", "Lid { public int |Size");
    let expected = [
        "object |Get<T>(int",
        of_box,
        "object |Get<T>(string",
        of_lid,
        "Box |box;",
        size,
        lid_size,
        of_lid,
        "object |Make",
        of_lid,
        "public Lid |Inner",
        size,
        lid_size,
        lid_size,
        size,
    ];
    check_members(&[BOXES], user, &expected);
}

/// `null` says nothing about a field, and its written type says it all.
#[test]
fn a_field_that_starts_as_nothing_has_its_written_type() {
    let user = "class Tree { private Box? _next; private Box? _last = null; void Go() { _next = null; _last = null; \
var size = _next!.|Size + _last?.|Size; if (_last == null) return; _last.|Size = 1; var it = _next; it.|Size = 1; } }";
    assert_eq!(meant(&[BOXES], user), [SIZE; 4]);
}

/// Where a type has static methods and others of a name that both take the arguments, only the place says which can run.
#[test]
fn a_call_does_not_choose_between_static_methods_and_others() {
    let mix = "namespace Kit; public class Mix { public static int Of(long by) => 1; public int Of(int by) => 2;
public static int Own() => |Of(1); public int Both() => |Of(1); public int First = |Of(1); class Inner { static int Go() => |Of(1); } }
class Held { Mix Mix = new Mix(); int Go() => Mix.|Of(1) + this.Mix.|Of(1); }";
    assert_eq!(meant(&[], mix), ["one of a.cs:1:53 Of + a.cs:1:82 Of"; 6]);
    let kit = ("kit.cs", "namespace Kit; public class Mix { public static int Of(long by) => 1; public int Of(int by) => 2; public int Own(int by) => 3; }");
    let user = "using Kit; using static Kit.Mix; class User { int Go(Mix mix) => Kit.Mix.|Of(1) + mix.|Of(1) + |Of(1) + |Of(1, 2); }";
    let (of_type, of_value) = ("kit.cs:1:53 Of", "kit.cs:1:82 Of");
    let both = "one of kit.cs:1:53 Of + kit.cs:1:82 Of";
    assert_eq!(meant(&[kit], user), [both, both, of_type, of_type]);
    // Only the one of a value takes a text. The compiler names it as well, and says that a value is missing.
    let text = (
        "kit.cs",
        "namespace Kit; public class Mix { public static int Of(long by) => 1; public int Of(string by) => 2; }",
    );
    assert_eq!(meant(&[text], "using Kit; class User { int Go() => Mix.|Of(\"a\"); }"), [of_value]);
    // `using static` brings nothing that needs a value.
    assert_eq!(meant(&[kit], "using static Kit.Mix; class User { int Go() => |Own(1); }"), ["External"]);
}

#[test]
fn static_imports_bring_extensions_only_for_receiver_calls() {
    let ops = ("ops.cs", "public static class Ops { public static int Twice(this int n) => n * 2; }");
    let other = ("other.cs", "public static class Other { public static int Twice(long n) => 3; }");
    for imports in ["using static Ops; using static Other;", "using static Other; using static Ops;"] {
        let text = format!("{imports} class Site {{ int Run() => |Twice(2) + 2.|Twice() + Ops.|Twice(2); }}");
        check_members(&[ops, other], &text, &["int |Twice(long", "int |Twice(this", "int |Twice(this"]);
    }
    check_members(&[ops], "using static Ops; class Site { int Run() => |Twice(2); }", &["External"]);
    let own = "static class Ops { public static int Twice(this int n) => n * 2;
        static int Here() => |Twice(2); class Nested { int Run() => |Twice(2); } }";
    check_members(&[], own, &["int |Twice(this", "int |Twice(this"]);
}

/// Two projects can each have a type of one name. What only the other one has is no member here.
#[test]
fn a_type_of_another_project_lends_no_members() {
    let other =
        "namespace Shared; public class Up { public static int Deep; } public class Other { public static int Only; }
public class Config : Up { public static int Secret; public class Inner { public static int Low; } }";
    let files = [
        (".csproj", ""),
        ("own.cs", "namespace Shared; public class Config { public static int Open; public class Inner { } }"),
        ("b/.csproj", ""),
        ("b/config.cs", other),
    ];
    let user = "using Shared; class Use { int Go() => Config.|Open + Config.|Secret + Config.|Deep + Config.Inner.|Low + Other.|Only; }";
    check_members(&files, user, &["int |Open", "External", "External", "External", "int |Only"]);
}

/// Any name can be the one of something in a file that nobody can read.
#[test]
fn a_file_without_a_text_leaves_names_open() {
    let kit = ("kit.cs", "public class Box { public int Size; }");
    let user = "class Use { |Gone it; |Box box; int Go() => box.|Size; }";
    let found = meant(&[kit, ("gone.cs", UNREAD)], user);
    assert_eq!(found, ["Unresolved(IncompleteUnit)", "kit.cs:1:14 Box", "kit.cs:1:31 Size"]);
    check_members(&[kit], user, &["External", "class |Box", "int |Size"]);
    let files = [kit, ("gone.cs", UNREAD)];
    assert_eq!(listed(&files, &user.replace('|', ""), "class |Box"), ["a.cs:1:22 Box", "UnreadableFile gone.cs"]);
}

/// The bases of a type can ask for what it holds.
#[test]
fn a_type_can_stand_in_what_it_extends() {
    let user = "class Up { public class Deep { public int Size; } } interface IRule<T> { }
class Low : Up, IRule<Low.|Lid> { public class Lid { public int Size; } int Go(Low.|Lid one, Low.|Deep two) => one.|Size + two.|Size; }";
    let expected = ["class |Lid", "class |Lid", "class |Deep", "Lid { public int |Size", "Deep { public int |Size"];
    check_members(&[], user, &expected);
    // This one does not compile, so nobody has to know what it means. Only no name may be called one of a package.
    let round = "class One : Two.|Inner { public class Other { } } class Two : One.|Other { public class Inner { } }";
    assert!(meant(&[], round).iter().all(|found| found != "External"));
}

/// Many ways can lead to one type. Each is looked at once, also in a circle, which does not compile.
#[test]
fn a_type_above_counts_once() {
    let mut text = String::from("public class Low : I0a { } public class Other { }\n");
    for at in 0..40 {
        for side in ["a", "b"] {
            text += &format!("public interface I{at}{side} : I{next}a, I{next}b {{ }}\n", next = at + 1);
        }
    }
    text += "public interface I40a : IRule<Low> { } public interface I40b { } public interface IRule<T> { }
public class Kit { public void Take(Other it) { } public void Take(IRule<Low> it) { } public void Take(string it) { }
  public T Put<T>(IRule<T> it) => default; public int Size; }
public class One : Two { public void Run() { } void Go() { Run(); } } public class Two : One { }";
    let user =
        "class Use { void Go(Low low, Kit kit, One one) { kit.|Take(low); kit.Put(low).|Size = 1; one.|Run(); } }";
    let expected = ["void |Take(IRule", "External", "void |Run()"];
    check_members(&[("kit.cs", &text)], user, &expected);
}

#[test]
fn the_number_of_type_arguments_tells_types_apart() {
    let user = "class Box<T> { } class Box<T, U> : Box<T> { } class A { } class B { }
static class S { static int F(Box<A, B> x) => 1; static int F(Box<A> x) => 2; static int Go(Box<A> one, Box<A, B> two) => |F(one) + |F(two); }";
    check_members(&[], user, &["int |F(Box<A> x)", "int |F(Box<A, B> x)"]);
}

/// `using Kit;` and `using static Kit.More;` bring one function, and not two.
#[test]
fn two_usings_can_bring_one_function() {
    let kit = "namespace Kit; public static class More { public static int Twice(this int it) => it * 2; }";
    let user = "using Kit; using static Kit.More; class Use { int Go() => 3.|Twice(); }";
    check_members(&[("kit.cs", kit)], user, &["int |Twice"]);
}

/// A function of the project shares its name with one of LINQ. An argument that nobody knows can be for either.
#[test]
fn an_unknown_argument_does_not_choose_between_the_project_and_linq() {
    let more = "using System; using System.Collections.Generic; static class More { public static int Count(this IEnumerable<int> all, int least) => 1;
public static int First(this IEnumerable<int> all, Func<int, int, bool> how) => 1; public static int Plain(this IEnumerable<int> all, int least) => 1; }";
    let user = "using System.Linq; class User { void Go(System.Collections.Generic.IEnumerable<int> all, Missing gone, int own) {
all.|Count(own); all.|Count(gone.It); all.|Count(x => x > 1); all.|First((x, y) => true); all.|First(gone.It); all.|Plain(gone.It); } }";
    let (count, first, plain) = ("more.cs:1:87 Count", "more.cs:2:19 First", "more.cs:2:102 Plain");
    let perhaps = |name: &str| format!("one of {name}");
    let expected = [count, &perhaps(count), "External", first, &perhaps(first), plain];
    assert_eq!(meant(&[("more.cs", more)], user), expected);
}

/// The grammar takes some values for types. C# has no cast with a name in front of such an operator, and an argument
/// declares nothing without `out`.
#[test]
fn a_value_between_brackets_is_no_type() {
    let user = "class Box { public int Size; } class User { Box box; int[] sizes; void Fill(int by) { } void Fill(string by) { }
void Check(bool one) { } void Check(bool one, bool two) { } void Go(int one, int two, int three) { Fill(|box.|Size * two);
Fill((|box.|Size) - |two); Fill((|one) * |box.|Size); Fill(\"a\" + (|sizes[|one]) + \"b\"); int[] all = { (|one) & |two };
int[] more = [1, |one * |two, .. |sizes, (|box.|Size) * |two];
|Check(|one < |two, |three > |one); |Check(|one < box.|Size, |two >= |one); var it = (|one < |two, |three > |one); } }";
    let (field, size, one, two) = ("Box |box", "int |Size", "int |one", "int |two");
    let (list, three, check) = ("int[] |sizes", "int |three", "void |Check(bool one, bool two)");
    let sums = [field, size, field, size, two, one, field, size, list, one, one, two, one, two, list, field, size, two];
    let pairs = [check, one, two, three, one, check, one, size, two, one, one, two, three, one];
    check_members(&[], user, &[&sums[..], &pairs[..]].concat());
}

/// The grammar takes `(one) { .. }` behind type arguments for a cast, the brackets around those for comparisons, and
/// `Make<Box, Lid>(one)` for two arguments.
#[test]
fn a_creation_with_type_arguments_keeps_its_names() {
    let shelf = "public class Shelf<T> { public Shelf(T one) { } public int Total; public T First; public T this[int at] => First; }
public class Map<K, V> { public Map(K one) { } }";
    let user = "class User { void Set(object it) { } void Set(int by, object it) { } static V Make<K, V>(K it) => default;
Shelf<Box> Go(Box one) { return new |Shelf<|Box>(|one) { |Total = one.|Size }; }
object All(Box[] all, Box one, Lid two) { |Set(new |Shelf<Lid>(|two) { Total = 1 }); |Set(it: new |Map<|Box, |Lid>(|one) { });
var both = (|Make<Box, Lid>(|one), one); both.Item2.|Size = 1; |Set(Make<Box, Lid>(one)); |Set((|all)[0].|Size);
return all.Length > 1 ? null : new |Shelf<Box>(|one)[0].|Size; } }";
    let (of_box, one, set) = ("Shelf<Box> Go(Box |one", "Box[] all, Box |one", "void |Set(object it");
    let (of_shelf, open) = ("class |Shelf<T>", "Unresolved(Unsupported)");
    let made = [of_shelf, "class |Box", of_box, "int |Total", "Box { public int |Size"];
    let given = [set, of_shelf, "Lid |two", set, open, "class |Box", "class |Lid", one];
    let rest = ["static V |Make", one, "Box { public int |Size", set, set, "Box[] |all", "Unresolved(UnknownReceiver)"];
    let last = [open, one, "Unresolved(UnknownReceiver)"];
    check_members(&[BOXES, ("shelf.cs", shelf)], user, &[&made[..], &given, &rest, &last].concat());
}

/// `??` takes the place of nothing, and `? :` keeps it.
#[test]
fn a_choice_can_lack_a_value() {
    let user = "class User { void Put(System.DateTime? at) { } void Put(System.DateTime at) { }
void Go(object any, System.DateTime? one, System.DateTime two) { |Put(any == null ? (System.DateTime?)null : (System.DateTime)any);
|Put(any == null ? two : one); |Put(one ?? two); |Put(one ?? one); |Put(two); } }";
    let (lacks, has) = ("void |Put(System.DateTime? at", "void |Put(System.DateTime at");
    check_members(&[], user, &[lacks, lacks, has, lacks, has]);
}

/// What stands in front of a type sees what the type holds.
#[test]
fn an_attribute_sees_the_members_of_its_type() {
    let user = "class MarkAttribute : System.Attribute { public MarkAttribute(object of, int most) { } }
[Mark(typeof(|Inner), |Most)] [|Own] class User { const int Most = 1; class Inner { } class OwnAttribute { } } [Mark(null, (int)|Red)] enum Color { Red } class Inner { }
[System.AttributeUsage(|AttributeTargets.|All)] class ShortAttribute : System.Attribute { int All; }";
    let own = ["{ const int Most = 1; class |Inner", "const int |Most", "a.cs:2:90 OwnAttribute and External"];
    check_members(&[], user, &[&own[..], &["enum Color { |Red", "External", "External"]].concat());
}

/// A second function gets what the first one makes, and no number: `SelectMany(box => box.All, (box, each) => ..)`.
#[test]
fn a_second_function_gets_what_the_first_one_makes() {
    let user = "using System.Linq; class Kit { public Box[] All; } class User { void Go(Kit[] kits, Box[] all) {
kits.SelectMany(kit => kit.|All, (kit, each) => kit.|All.Length + each.|Size); all.ToDictionary(box => box.|Size, box => box.|Inner);
all.GroupBy(box => box.|Size, (size, group) => group.Sum(box => box.|Size)); all.GroupBy(box => box.|Size, box => box.|Inner); } }";
    let (all, size, inner, open) =
        ("Box[] |All", "Box { public int |Size", "public Box |Inner", "Unresolved(UnknownReceiver)");
    check_members(&[BOXES], user, &[all, all, open, size, inner, size, open, size, inner]);
}

/// The other arm or the value before `??` says what `new()` makes, not the place.
#[test]
fn a_creation_without_a_type_takes_that_of_the_other_arm() {
    let user = "class User { void Go(bool isNew, Box box) { object any = isNew ? new() { |Size = 1 } : box; any = isNew ? box : new() { |Size = 1 };
any = box ?? new() { |Size = 1 }; Lid lid = isNew ? new() { |Size = 1 } : null; } }";
    let size = "Box { public int |Size";
    check_members(&[BOXES], user, &[size, size, size, "Lid { public int |Size"]);
}

/// Each function in such a block takes the value before the dot first. Nobody reads one with type parameters.
#[test]
fn a_block_of_extensions_holds_functions_for_values() {
    let more = "namespace Kit { public static class More {
extension(Box box) { public int Grow(int by) => box.Size + by; public static Box Make() => null; }
extension(Lid lid) { public int Grow(int by) => lid.Size + by; } } }";
    let user =
        "using Kit; class User { void Go(Box box, Lid lid) { box.|Grow(1); lid.|Grow(1); More.|Grow(box, 1); } }";
    let of_box = "(Box box) { public int |Grow(int by)";
    check_members(&[BOXES, ("more.cs", more)], user, &[of_box, "(Lid lid) { public int |Grow(int by)", of_box]);
}

/// The grammar cannot read a block with a property or with type parameters, and ends the class behind it. So the functions
/// behind it stand nowhere, and can be used anywhere.
#[test]
fn what_follows_an_unread_block_of_extensions_is_open() {
    let user = "class User { int Go(Box box) => box.Late() + More.Own(1) + box.Same(); }";
    let late = "public static int Late(this Box it) => 1; public static int Own(int by) => by; }";
    for block in [
        "extension(Box box) { public int Double => 2; public int Same() => 1; }",
        "extension<T>(T it) { public T Same() => it; }",
    ] {
        let more = format!("public static class More {{\n{block}\npublic static int First(this Box it) => 1;\n{late}");
        for name in ["|Late", "|Own", "|Same"] {
            let own = listed(&[BOXES, ("more.cs", &more)], user, &format!("{name}("));
            assert!(
                own.iter().any(|place| place.starts_with("OpenUse") || place.starts_with("a.cs")),
                "{name} {own:?}"
            );
        }
    }
}

/// `shop.Get<(int Id, Box Of)>(1)` comes out of the grammar as two comparisons.
#[test]
fn a_call_with_a_tuple_of_named_parts_is_no_comparison() {
    let shop = "public class Shop { public T Get<T>(int by) => default; public T Get<T>(string by) => default;
public System.Threading.Tasks.Task<T> Find<T>(int by) => null; }";
    let user = "class User { static T Make<T>(Box from) => default; async void Go(Shop shop, Box box, int two) {
var one = shop.|Get<(int Id, |Box Of)>(|two).|Of.|Size;
var all = (Lid)shop.|Get<(int Id, Lid Of)>(\"x\").|Of; all.|Size = shop.|Get<(int Id, Box Of)>(1).|Id + |two;
var got = await shop.|Find<(Box Of, Lid To)>(box.|Size); got.|To.|Size = got.|Of.|Size;
two = |Make<(int Id, Lid Of)>(|box).|Of.|Size; bool less = box.|Size < |two && |two > (box.|Size); } }";
    let (by_number, by_text, two, lid_size) = ("|Get<T>(int by)", "|Get<T>(string by)", "int |two)", LID_SIZE);
    let one = [by_number, "public class |Box", two, "Box |Of)>(two)", SIZE];
    let all = [by_text, "Lid |Of)>(\"x\")", lid_size, by_number, "int |Id, Box Of)>(1)", two];
    let got = ["|Find<T>", SIZE, "Lid |To)", lid_size, "Box |Of, Lid To", SIZE];
    let last = ["static T |Make", "Box |box", "Lid |Of)>(box)", lid_size, SIZE, two, two, SIZE];
    check_members(&[BOXES, ("shop.cs", shop)], user, &[&one[..], &all, &got, &last].concat());
}

/// XML has a way of its own to write `Pack<T>`.
#[test]
fn documentation_can_write_brackets_by_their_names() {
    let text = "class Doc { /** <see cref=\"|Pack&lt;T&gt;.|Add(T)\"/> */ void Go() { } }
class Pack<T> { public void Add(T it) { } } class Pack { public void Add(int it) { } }";
    check_members(&[], text, &["class |Pack<T>", "void |Add(T it)"]);
}

/// A parameter of type `dynamic` takes any argument, so no function for the value comes into question. Nobody knows what the
/// value is: inside of the method, in a function literal, or behind `out`.
#[test]
fn a_dynamic_parameter_takes_any_argument() {
    let kit = "using System; public class Db { public int Run(string by, dynamic of = null) => of.Size; public int Go(dynamic? of, int by) => 1; public int Size; }
public static class More { public static int Run(this IDisposable db, string by, object of) => 1; public static int Go(this IDisposable db, object of, int by) => 2; }";
    let user = "class Use { void All(Db db, Db other) { var by = \"a\" + 1; db.|Run(by, new { Id = 1 }); db.|Run(by, (object)other); db.|Go(other, 1); } }";
    let run = "kit.cs:1:44 Run";
    assert_eq!(meant(&[("kit.cs", kit)], user), [run, run, "kit.cs:1:101 Go"]);
    let values =
        "class Use { public int Size; void Take(out dynamic of) { of = null; } void Go(dynamic of) { of.|Size(); }
void All() { System.Action<dynamic> go = (dynamic it) => it.|Size(); Take(out var one); one.|Size(); } }";
    assert_eq!(meant(&[], values), ["Unresolved(UnknownReceiver)"; 3]);
}
