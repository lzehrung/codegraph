//! Which member a name means in C#, and which of several methods a call runs.

use super::csharp::listed;
use super::support::{ask, everything, Fixture};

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
    let near = "class Up { public void Go(int size) { } } class Low : Up { public void Go(long size) { } void All() { |Go(1); base.|Go(1); } }";
    check_members(&[], near, &["Low : Up { public void |Go(long", "Up { public void |Go(int"]);
    // Which numbers can stand for others is no guess, except for a constant that a smaller type can hold.
    let numbers = "class Sum { int Add(int one, int two) => 1; double Add(double one, double two) => 1; void Put(byte one) { } void Put(string one) { } void Put(long one) { }
  void All(long most, short least) { |Add(1, 2); |Add(1, 2.5); |Add(most, 1); |Add(least, 1f); |Put(most); } }";
    let (whole, real) = ("int |Add(int", "double |Add(double");
    check_members(&[], numbers, &[whole, real, real, real, "void |Put(long"]);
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
    assert_eq!(meant(&[], days), ["External", "one of a.cs:1:39 Days"]);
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
(price * count).|Say(); (count + 1).|Say(); (count * 1.5).|Say(); (marks[0] + marks[1]).|Say(); (name + count).|Say(); (-price).|Say(); Math.Round(price * count, 2).|Say(); Math.Max(count, 1).|Say(); (color & Color.Blue).|Say();
Enum.Parse<Color>(name).|Say(); Enum.GetValues<Color>()[0].|Say(); if (int.TryParse(name, out var size)) size.|Say(); if (Enum.TryParse<Color>(name, out var found)) found.|Say();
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
    let expected = [
        &letter, &text_, &text_, &text_, &many, &text_, &text_, &many, &text_, &many, &text_, &whole, &whole, &date,
        &whole, &text_, &exact, &whole, &real, &whole, &text_, &exact, &exact, &whole, &color, &color, &color, &whole,
        &color,
    ];
    check_members(&[("kit.cs", kit)], text, &expected.map(|quote| quote.as_str()));
}

/// Which arguments cannot stand for a parameter is certain where the project says nothing about converting them.
#[test]
fn a_value_only_stands_for_what_it_is() {
    let kit = "class Shape { } class Round : Shape { } enum Color { Red } class Money { public static implicit operator Money(int amount) => null; } 
interface IShow { } class Card : IShow { } delegate int Pick(int one, int two);
";
    let text = "using System; class User { void Show(Shape it) { } void Show(string it) { } void Show(Color it) { } void Show(int[] it) { }
void Pay(Money it) { } void Pay(string it) { } void Put(IShow it) { } void Put(Shape it) { } void Run(Func<int, int> of) { } void Run(Func<int, int, int> of) { } void Run(string of) { } void Do(Pick of) { } void Do(Action of) { }
void Go(Round round, Card card, object any) {
|Show(round); |Show(Color.Red); |Show(\"a\"); |Show(new int[1]); |Pay(\"a\"); |Put(card); |Put(round); |Run(it => it); |Run((one, two) => one); |Do((one, two) => one); |Do(() => { }); |Do(delegate { }); |Pay(1);
} }";
    let (many, one) = ("Func<int, int, int> of", "Func<int, int> of");
    let of = |name: &str, takes: &str| format!("void |{name}({takes}");
    let expected = [
        of("Show", "Shape"),
        of("Show", "Color"),
        of("Show", "string"),
        of("Show", "int[]"),
        of("Pay", "string"),
        of("Put", "IShow"),
        of("Put", "Shape"),
        of("Run", one),
        of("Run", many),
        of("Do", "Pick"),
        of("Do", "Action"),
    ];
    let place = |quote: &String| at("a.cs", text, quote);
    let both = |one: &str, other: &str| format!("one of {} + {}", place(&of("Do", one)), place(&of("Do", other)));
    let expected: Vec<_> =
        expected.iter().map(place).chain([both("Pick", "Action"), place(&of("Pay", "Money"))]).collect();
    assert_eq!(meant(&[("kit.cs", kit)], text), expected);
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

/// An operator of the project gives what it says, and only for operands that it takes.
#[test]
fn an_operator_gives_what_it_declares() {
    let user = "struct Money { public Box From; public static Box operator +(Money one, Money other) => null; public static Lid operator *(Money one, int by) => null;
public static Money operator -(Money one) => one; } class User { void Go(Money one, Money other) { (one + other).|Size = 1; (one * 2).|Size = 1;
(-one).|From = null; (one * other).|Size = 1; } }";
    let expected = [SIZE, LID_SIZE, "a.cs:1:27 From", "Unresolved(UnknownReceiver)"];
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

/// The grammar ends the types around such a block too early, so nothing behind it is where it seems to be.
#[test]
fn a_block_of_extensions_is_a_doubt() {
    let more = "namespace Kit { public static class More { extension(Box box) { public int Double => 2; public int Grow(int by) => by; } } public class Late { } }";
    let user = "using Kit; class User { |Late late; void Go(Box box) { box.|Grow(1); box.|Size = 1; box.|Double = 2; box.|Gone(); } }";
    let lost = "Unresolved(Unsupported)";
    assert_eq!(meant(&[BOXES, ("more.cs", more)], user), ["more.cs:1:137 Late", lost, SIZE, lost, "External"]);
}

/// Documentation can name a constructor and what has no name.
#[test]
fn documentation_names_constructors_and_operators() {
    let user =
        "/// <see cref=\"Case.|Case(|Lid)\"/> <see cref=\"operator +(|Pack{int}, |Box)\"/> <see cref=\"this[|Lid]\"/>
class Case { public Case() { } public Case(Lid lid) { } } class Pack<T> { }";
    let expected = ["a.cs:2:39 Case", "boxes.cs:3:14 Lid", "a.cs:2:65 Pack", "boxes.cs:2:14 Box", "boxes.cs:3:14 Lid"];
    assert_eq!(meant(&[BOXES], user), expected);
}
