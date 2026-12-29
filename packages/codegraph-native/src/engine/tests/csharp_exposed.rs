//! Which properties of a C# program a package can find by their names.

use super::support::{everything, Fixture};
use crate::engine::answers::{references, Declared, DoubtKind, Purpose};
use crate::engine::facts::Flags;

/// Whatever only a package keeps from getting another name, each with the word at the place that shows it to one.
fn seen(files: &[(&str, &str)]) -> Vec<String> {
    let now = Fixture::new(files).now();
    let mut found = Vec::new();
    for &file in now.listed() {
        let facts = now.facts(file).unwrap();
        for (decl, each) in facts.decls.iter().filter(|(_, each)| each.flags.has(Flags::MEMBER)) {
            let refused = references(&now, Declared { file, decl }, Purpose::Rename, 1).obstacles;
            for doubt in refused.iter().filter(|doubt| doubt.kind == DoubtKind::Exposed) {
                let (there, at) = (now.facts(doubt.file).unwrap(), doubt.at.unwrap());
                found.push(format!("{} by {}", facts.text(each.name), there.text(there.uses[at].name)));
            }
        }
    }
    found
}

/// A `Lid` is a `Box`, and so is a `Cup`. Nothing has to do with a `Saw`.
const TYPES: &str = "using System; using System.Collections.Generic; using Pack;
public class Box { public int OfBox { get; set; } public int Field; int own; internal int near; public static int all; }
public class Lid : Box { public int OfLid { get; } public int Count() => 1; }
public class Cup : Box { public int OfCup { get; } }
public class Saw { public int OfSaw { get; } }";

/// What a package gets to see where a method of the project has this code.
fn seen_in(code: &str) -> Vec<String> {
    let takes = "Box box, Lid lid, Saw saw, View view, IServices services, Db db, Jar jar";
    let own = "using Pack; class Db : DbContext { } class Jar : IEnumerable<int> { }";
    seen(&[
        ("own.cs", own),
        ("types.cs", TYPES),
        ("use.cs", &format!("using Pack; class Use {{ void Go({takes}) {{ {code} }} }}")),
    ])
}

#[test]
fn a_package_finds_what_it_is_given_by_name() {
    let by = |names: &[&str], word: &str| names.iter().map(|name| format!("{name} by {word}")).collect::<Vec<_>>();
    // A `Box` can be a `Lid`, and a `Lid` has all that a `Box` has.
    let of_box = ["OfBox", "Field", "OfLid", "OfCup"];
    let of_lid = ["OfBox", "Field", "OfLid"];
    let cases: [(&str, &[&str], &str); 25] = [
        ("Store.Put(box);", &of_box, "Put"),
        ("Store.Put(lid);", &of_lid, "Put"),
        ("new Parcel(lid);", &of_lid, "Parcel"),
        ("Store.Put(new { It = lid });", &["OfBox", "Field", "OfLid", "It"], "Put"),
        ("Store.Put((It: lid, 1));", &of_lid, "Put"),
        ("Store.Put(new[] { lid });", &of_lid, "Put"),
        ("Store.Put(new List<Lid>());", &of_lid, "Put"),
        ("var all = Store.Get<Saw>(1);", &["OfSaw"], "Get"),
        ("Table<Saw> all = null;", &["OfSaw"], "Table"),
        ("DbSet<Saw> all = null;", &["OfSaw"], "DbSet"),
        ("var type = typeof(Saw);", &["OfSaw"], "Saw"),
        ("var row = saw.Adapt();", &["OfSaw"], "Adapt"),
        ("view.Model = saw;", &["OfSaw"], "Model"),
        ("view.Bag[\"saw\"] = saw;", &["OfSaw"], "Bag"),
        ("var made = new View { Model = saw };", &["OfSaw"], "Model"),
        ("services.Run(() => new Saw());", &["OfSaw"], "Run"),
        ("services.Run((Saw one) => 1);", &["OfSaw"], "Run"),
        ("Unknown.Thing.Put(saw);", &["OfSaw"], "Put"),
        ("services.Add<Saw>();", &["OfSaw"], "Add"),
        ("Store.Put(Tuple.Create(1, saw));", &["OfSaw"], "Put"),
        ("Store.Put(new List<Saw> { saw }.ToLookup(one => one.OfSaw));", &["OfSaw"], "Put"),
        ("object any = null; Store.Put(any ?? saw);", &["OfSaw"], "Put"),
        ("var one = db.Find<Saw>(1);", &["OfSaw"], "Find"),
        ("db.Remove(saw);", &["OfSaw"], "Remove"),
        ("Pack.Shop.Order(saw);", &["OfSaw"], "Order"),
    ];
    for (code, names, word) in cases {
        assert_eq!(seen_in(code), by(names, word), "{code}");
    }
}

/// The platform only keeps such values, compares them or hands them on.
#[test]
fn a_collection_looks_for_no_name() {
    let quiet = "var all = new List<Saw> { saw }; all.Add(saw); HashSet<Saw>? some = null; if (some.Contains(saw)) { }
        var found = all.Where(one => one != saw).Aggregate((one, two) => two); System.Threading.Interlocked.Exchange(ref saw, null);
        var none = Array.Empty<Saw>(); ReferenceEquals(saw, null); Func<Saw, bool> test = null; test.Invoke(saw); test(saw);
        Task<Saw> task = Task.FromResult(saw); var same = string.IsNullOrEmpty(saw.ToString()); object any = saw; if (any is Saw) { }
        jar.Any(); var many = jar.Where(one => saw != null).Cast<Saw>(); var all = System.Collections.Generic.List<Saw>.Empty;";
    assert_eq!(seen_in(quiet), [""; 0]);
}

/// Whoever sees a value sees what is in it, and all that code of the project has put in there as something else.
#[test]
fn a_value_shows_what_it_holds() {
    let use_of = |code: &str| format!("using Pack; class Use {{ void Go(Saw saw) {{ {code} }} }}");
    let held =
        "class Page { public List<Line> Lines { get; } private Saw saw; } class Line { public Color Tone { get; } }
enum Color { Red } class Shelf<T> { public T Item { get; } }";
    let shown = |code: &str| seen(&[("types.cs", TYPES), ("held.cs", held), ("use.cs", &use_of(code))]);
    assert_eq!(shown("Store.Put(new Page());"), ["Lines by Put", "Tone by Put", "Red by Put"]);
    assert_eq!(shown("Store.Put(new Shelf<Saw>());"), ["Item by Put", "OfSaw by Put"]);
    assert_eq!(shown("var shelf = new Shelf<Saw>();"), [""; 0]);

    let code = "record Letter(object Body); record Kept(object Body); class Reply { public object Data { get; set; } }
class Late { public object Data { get; } public Late(object data) { Data = data; } }
static class Json {
    public static string To<T>(this T value) => Pack.Json.Write(value);
    public static string Again(object value) => value.To();
    public static T From<T>(string text) => Pack.Json.Read<T>(text);
    public static void Any(dynamic value) => Store.Put(value);
    public static void Check(object value, string name) { if (value == null) throw new Failure(name); }
}";
    let through = |text: &str| seen(&[("types.cs", TYPES), ("code.cs", code), ("use.cs", &use_of(text))]);
    let of_saw = |code: &str| {
        let found = through(code);
        found.into_iter().filter(|each| each.starts_with("OfSaw")).collect::<Vec<_>>()
    };
    for (code, word) in [
        ("saw.To();", "Write"),
        ("Json.Again(saw);", "Write"),
        ("var read = Json.From<Saw>(\"\");", "Read"),
        ("Json.Any(saw);", "Put"),
        ("Store.Put(new Letter(saw));", "Put"),
        ("Store.Put(new Reply { Data = saw });", "Put"),
        ("Store.Put(new Late(saw));", "Put"),
    ] {
        assert_eq!(of_saw(code), [format!("OfSaw by {word}")], "{code}");
    }
    // Nobody hands these on.
    assert_eq!(of_saw("Json.Check(saw, \"saw\"); var kept = new Kept(saw); Store.Put(new Letter(1));"), [""; 0]);
}

/// A package makes values of a class below one of its own, and of an interface that nothing in the project implements.
#[test]
fn a_package_runs_code_of_the_project() {
    let of = |code: &str| seen(&[("types.cs", TYPES), ("code.cs", code)]);
    let page = "using Pack; class Page : Controller { public Saw Get(Lid lid) => null; Cup Own() => null; }";
    assert_eq!(of(page), ["OfBox by Get", "Field by Get", "OfLid by Get", "OfSaw by Get"]);
    let kept =
        "using System; interface IPage : IDisposable { Saw Get(); } class Page : IPage { public Saw Get() => null; }
class Failure : Exception { public Saw Saw { get; } } class Saws : List<Saw> { public Saw First() => null; }";
    assert_eq!(of(kept), [""; 0]);
    let remote = "using Pack; interface IRemote { Task<Saw> Get(); } class Use { object made = Rest.For<IRemote>(); }";
    assert_eq!(of(remote), ["OfSaw by For"]);
    let own = "class Remote : IRemote { public Task<Saw> Get() => null; }";
    assert_eq!(of(&format!("{remote} {own}")), [""; 0]);
}

#[test]
fn another_file_can_show_a_type() {
    let put = "class Use { void Go(Lid lid) { Store.Put(lid); } }";
    let mut project = Fixture::new(&[("types.cs", TYPES), ("use.cs", "class Use { }")]);
    let steps: [(&str, &[Option<&str>]); 4] = [
        ("use.cs", &[Some(put), Some("class Use { void Go(Lid lid) { lid.Count(); } }"), Some(put)]),
        // The value gets a type from the project, which tells what it holds.
        ("store.cs", &[Some("class Store { public static void Put(object it) { } }"), None]),
        (
            "more.cs",
            &[Some("class Jar { public Lid Top { get; } } class More { object all = Rest.For<Jar>(); }"), None],
        ),
        ("types.cs", &[Some(&TYPES.replace("Lid : Box", "Lid : Saw")), Some(TYPES)]),
    ];
    for (path, texts) in steps {
        for text in texts {
            everything(&project.now());
            project.edit(path, *text);
            assert_eq!(everything(&project.now()), everything(&project.fresh()), "{path} {text:?}");
        }
    }
}
