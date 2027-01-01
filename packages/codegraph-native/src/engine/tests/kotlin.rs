//! Kotlin declarations, their visibility, and the boundary between source sets.
use super::stored::{kept, reopen};
use super::support::{ask, declared_in, everything, listed_as, offset_of, uses_of, Fixture};
use crate::engine::answers::{references, rename_references, Purpose};

fn check(others: &[(&str, &str)], text: &str, sites: &[(&str, &str)]) {
    let files: Vec<_> = others.iter().copied().chain([("Use.kt", text)]).collect();
    let g = Fixture::new(&files).now();
    for &(site, target) in sites {
        let found = ask(&g, "Use.kt", text, site);
        if target == "External" {
            assert_eq!(found, ["External"], "{site}");
        } else if target.is_empty() {
            assert!(
                matches!(&found[..],[one] if ["Unresolved(", "Ambiguous(", "one of "].iter().any(|open| one.starts_with(open))),
                "{site}: {found:?}"
            );
        } else {
            let (file, quote) = target.split_once('#').unwrap_or(("Use.kt", target));
            let (_, source) = files.iter().find(|(p, _)| *p == file).unwrap();
            let expected = ask(&g, file, source, quote);
            assert!(expected[0].starts_with(file), "{target}: {expected:?}");
            assert_eq!(found[0], expected[0], "{site}");
        }
    }
}

#[test]
fn script_names_belong_to_one_file_and_survive_unread_receivers() {
    let source = r#"plugins { kotlin("jvm") }
val appVersion = "1.0"
fun tag(name: String) = "v$name"
class Box { fun hit() = 1 }
val b = Box()
b.hit()
tasks.register("show") {
  val label = tag(appVersion)
  doLast { println(label); fromGradle() }
}"#;
    let decoy = ("Other.kt", "fun tag(n: Int) = n
class Other { fun hit() = 2 }");
    let script = ("build.gradle.kts", source);
    super::likely::check(&[decoy, script], &[
        ("$|name", "", "tag(|name"), ("b = |Box", "", "class |Box"),
        ("|b.hit()", "", "val |b"), ("b.|hit()", "", "Box { fun |hit"),
        ("label = |tag", "", "fun |tag(name"), ("tag(|appVersion", "", "val |appVersion"),
        ("println(|label", "", "val |label"), ("; |fromGradle", "UnknownName", ""),
    ]);
    renamed(&[decoy, script], 1, "fun |tag", "format", &[(1, "fun |tag"), (1, "label = |tag")]);
    check(&[script, decoy], "fun use() { tag(1); Box(); println(appVersion) }", &[
        ("{ |tag", "Other.kt#fun |tag"), ("; |Box", ""), ("println(|appVersion", ""),
    ]);
}

#[test]
fn scripts_read_project_imports_without_exporting_their_own_declarations() {
    let helper = ("Tool.kt", "package p\nfun helper() = 1");
    let script = ("run.main.kts", "import p.helper\nval amount = helper()\nfun show() = println(amount)");
    let other = ("other.kts", "val amount = 9\nprintln(amount)");
    super::likely::check(&[helper, other, script], &[
        ("= |helper()", "", "fun |helper"), ("println(|amount", "", "val |amount = helper"),
    ]);
    let caller = ("Use.kt", "fun read() = amount");
    let mut p = Fixture::new(&[helper, script, other, caller]);
    for (from, to) in [(script.0, "ToolScript.kt"), ("ToolScript.kt", script.0)] {
        let now = p.rename(from, to);
        let expected = everything(&p.fresh());
        assert_eq!(everything(&now), expected);
        let (restored, stale) = reopen(&p, &kept(&now));
        assert!(stale.is_empty());
        assert_eq!(everything(&restored), expected);
        let answer = ask(&now, caller.0, caller.1, "= |amount");
        assert_eq!(answer[0].starts_with("ToolScript.kt"), to == "ToolScript.kt", "{answer:?}");
    }
}
#[test]
fn bare_defaults_are_reads_not_extra_constructor_properties() {
    let text = "const val amount = 7
class Probe(val start: Int = amount) { val n = amount }
fun outside() = amount";
    check(&[], text, &[("start: Int = |amount", "val |amount"), ("n = |amount", "val |amount"), ("outside() = |amount", "val |amount")]);
    renamed(&[("Use.kt", text)], 0, "val |amount", "total", &[
        (0, "val |amount"), (0, "start: Int = |amount"), (0, "n = |amount"), (0, "outside() = |amount"),
    ]);
}

#[test]
fn nullable_callback_results_do_not_make_the_callback_optional() {
    let text = "class Child(val transform: () -> String?, val optional: (() -> String)?) {
        fun read() = transform()
        fun broken() = optional()
    }";
    check(&[], text, &[("read() = |transform", "val |transform"), ("broken() = |optional", "")]);
}

/// Forms from everyday code that lost their target with a base, a scope or a package that nobody has read.
#[test]
fn what_nobody_has_read_never_hides_what_stands_further_out() {
    let lib = ("Lib.kt", "package lib\nopen class Base { fun run() = 1 }\nfun StringBuilder.line(s: String) = append(s)");
    let text = "package app
import far.Screen
import java.io.File as Source
import lib.line
sealed class Shape { class Box(val side: Int) : Shape() { fun area() = side } }
fun Shape.size() = when (this) { is Shape.Box -> side; else -> 0 }
fun Shape.wide() = if (this is Shape.Box) area() else 1
fun Source.tag() = 1
class Main : Screen(), Runnable { fun go(file: Source) { load(LIMIT); file.apply { tag() }; buildString { line(TEXT) } }
 fun load(n: Int) = n
 companion object { const val LIMIT = 1; const val TEXT = \"a\" } }
class Own : lib.Base()
fun <T> T.bound() where T : lib.Base { run() }
data class Point(val x: Int, val y: Int) { fun moved() = copy(x = x + 1) }
class Relay(val start: Long) { constructor(amount: Int) : this(start = 1L)
 fun again() = Relay(amount = 1) }
fun later(o: Own) = o.run()";
    check(
        &[lib],
        text,
        &[
            ("Box -> |side", "val |side"),
            ("Box) |area", "fun |area"),
            ("{ |load(LIMIT", "fun |load"),
            ("load(|LIMIT", "val |LIMIT"),
            ("apply { |tag", "fun Source.|tag"),
            ("{ |line(", "Lib.kt#StringBuilder.|line"),
            ("line(|TEXT", "val |TEXT"),
            ("Base { |run", "Lib.kt#fun |run"),
            ("copy(|x", "Point(val |x"),
            ("this(|start", "Relay(val |start"),
            ("Relay(|amount = 1", "constructor(|amount"),
            ("o.|run", "Lib.kt#fun |run"),
        ],
    );
}
#[test]
fn a_member_of_the_receiver_counts_only_where_it_can_be_used() {
    let text = "class Hidden { private fun one() = 1; protected fun two() = 2; fun three() = 3 }
fun build(block: Hidden.() -> Unit) = Hidden().block()
fun pick(flag: Boolean) = 0
fun pick(block: Hidden.() -> Unit) = 1
class Main { fun one() = 4; fun two() = 5; fun three() = 6; fun toString(n: Int) = n
 fun go() { build { one(); two(); three() }; pick { three() } }
 fun text(s: StringBuilder) = s.apply { append(1) }
 fun append(n: Int) = n }";
    let sites = [
        ("build { |one", "class Main { fun |one"),
        ("(); |two", "4; fun |two"),
        ("two(); |three()", "= 2; fun |three"),
        ("pick { |three", "= 2; fun |three"),
        ("apply { |append", "External"),
    ];
    check(&[], text, &sites);
}
#[test]
fn unread_files_can_introduce_package_overloads_until_repaired() {
    let api = "package lib\nfun select(n: Int) = n\nclass Service(val n: Int)";
    let text = "package app\nimport lib.*\nfun run(): Service = Service(select(1))";
    for bad in
        [super::support::UNREAD, "package lib\nclass Before\n\"\nfun Service(s: String) = s\nfun select(s: String) = s"]
    {
        let mut f = Fixture::new(&[("Api.kt", api), ("Gap.kt", bad), ("Use.kt", text)]);
        let broken = f.now();
        for name in ["class |Service", "fun |select"] {
            let target = declared_in(&broken, "Api.kt", api, name);
            assert!(!references(&broken, target, Purpose::Read, 1).is_complete(), "{bad}: {name}");
        }
        let g = f.edit("Gap.kt", Some("package lib\nclass Other"));
        for site in ["= |Service", "Service(|select"] {
            assert!(ask(&g, "Use.kt", text, site)[0].starts_with("Api.kt"), "{site}");
        }
        assert_eq!(everything(&g), everything(&f.fresh()));
        assert_eq!(everything(&g), everything(&reopen(&f, &kept(&g)).0));
    }
}
#[test]
fn a_known_library_receiver_hides_only_its_own_names() {
    let text = "import io.ktor.server.routing.get\nval application = 1\nclass Scope { val call = 2\nfun test() = get(\"/\") { call + application + local() }\nfun local() = 3\nfun elsewhere() = call + application }";
    check(
        &[],
        text,
        &[
            ("{ |call +", "External"),
            ("+ |application +", "External"),
            ("+ |local()", "fun |local"),
            ("elsewhere() = |call", "val |call"),
            ("elsewhere() = call + |application", "val |application"),
        ],
    );
    let other = text.replace("io.ktor.server.routing", "outside");
    check(&[], &other, &[("{ |call +", "val |call"), ("+ |application +", "val |application")]);
}
#[test]
fn non_null_guard_in_when_selects_the_non_null_overload() {
    let text = "import kotlin.Boolean\nclass Box { fun value(v: Boolean) = 1\nfun value(v: Boolean?): Int = when { v != null -> value(v); else -> 0 } }";
    check(&[], text, &[("-> |value", "fun |value(v: Boolean)")]);
}
#[test]
fn imported_builtin_and_default_are_the_same_in_an_override() {
    let base = ("Base.kt", "package app\nopen class Base { open fun name(s: String) = 0 }");
    let text = "package app\nimport kotlin.String\nclass Child : Base() { override fun name(s: String) = 1\nfun write(n: Int) = apply { name(n.toString()) } }";
    check(&[base], text, &[("apply { |name", "fun |name")]);
}

#[test]
fn implicit_receivers_try_members_then_extensions_before_the_next_receiver() {
    let files = [
        ("Lib.kt", "package lib\nimport app.Box\nfun Box.hit() = 1\nfun Box.win() = 1"),
        ("Star.kt", "package star\nimport app.Box\nfun Box.hit() = 2\nfun Box.tick() = 2\nfun Box.last() = 2"),
    ];
    let text = "package app\nimport lib.hit\nimport lib.win\nimport star.*\nopen class Box { fun win() = 3 }\nfun hit() = 0\nfun Box.hit() = 4\nfun Box.tick() = 4\nfun last() = 0\nfun <T : Box> T.probe() = hit() + tick() + last() + win()\nclass Outer {\n fun hit() = 0\n fun Box.hit() = 5\n fun go(box: Box) = with(box) { hit() }\n fun Box.inner() = run { hit() }\n}";
    check(
        &files,
        text,
        &[
            ("probe() = |hit", "Lib.kt#Box.|hit"),
            ("+ |tick()", "Box.|tick"),
            ("+ |last()", "Star.kt#Box.|last"),
            ("+ |win()", "fun |win()"),
            ("with(box) { |hit", "Box.|hit() = 5"),
            ("run { |hit", "Box.|hit() = 5"),
        ],
    );
    check(&[], "package app\nimport java.io.File as Subject\nfun Subject.probe() = 1\nfun probe() = 0\nfun use(file: Subject) = file.apply { probe() }", &[("apply { |probe", "Subject.|probe")]);
}

#[test]
fn an_outside_callback_does_not_erase_names_in_known_scopes() {
    let data = "package data\nobject Prices { fun all() = 1 }\nclass Row(val n: Int)\nfun loadRows() = 2";
    let text = "package shop\nimport data.Prices\nimport data.Row\nimport data.loadRows\nimport external.route\nclass Service { fun count() = 1 }\nfun helper() = 2\nclass Shop(private val service: Service) { fun routes() { val limit = 3\nroute { route { val p = Prices.all(); val r = Row(4); val rows = loadRows(); val c = service.count(); val h = helper(); println(limit) } } } }";
    check(
        &[("Data.kt", data)],
        text,
        &[
            ("p = |Prices", "Data.kt#object |Prices"),
            ("Prices.|all", "Data.kt#fun |all"),
            ("r = |Row", "Data.kt#class |Row"),
            ("rows = |loadRows", "Data.kt#fun |loadRows"),
            ("c = |service", "val |service"),
            ("service.|count", "fun |count"),
            ("h = |helper", "fun |helper"),
            ("println(|limit", "val |limit"),
        ],
    );
    let g = Fixture::new(&[("Use.kt", text), ("Data.kt", data)]).now();
    for (file, source, marker) in [
        ("Data.kt", data, "object |Prices"),
        ("Data.kt", data, "class |Row"),
        ("Data.kt", data, "fun |loadRows"),
        ("Use.kt", text, "val |limit"),
        ("Use.kt", text, "fun |helper"),
        ("Use.kt", text, "val |service"),
    ] {
        let target = declared_in(&g, file, source, marker);
        let answer = references(&g, target, Purpose::Read, 1);
        assert!(answer.is_complete(), "{marker}: {:?}", answer.doubts);
        assert!(!answer.sites.is_empty(), "{marker}");
    }
}

#[test]
fn aliases_explicit_imports_package_and_stars_in_order() {
    let files = [
        ("A.kt", "package lib\nclass Item { class Key }\ntypealias Id = Item\nprivate class Mine"),
        ("B.kt", "package app\nclass Item\nclass Peer"),
        ("C.kt", "package other\nclass Peer\nclass Id"),
    ];
    check(&files, "package app\nimport lib.Item as Box\nimport lib.*\nimport other.*\nfun f(b: Box, k: Box.Key, p: Peer, i: Item, u: Id, v: Mine) = b", &[
        ("lib.|Item", "A.kt#class |Item"), ("as |Box", "A.kt#class |Item"), ("b: |Box", "A.kt#class |Item"),
        ("Box.|Key", "A.kt#class |Key"), ("p: |Peer", "B.kt#class |Peer"), ("i: |Item", "B.kt#class |Item"),
        ("u: |Id", ""), ("v: |Mine", ""), ("= |b", "f(|b"),
    ]);
    check(
        &files,
        "package app\nimport lib.Item\nfun f(x: Item): lib.Id = x",
        &[("x: |Item", "A.kt#class |Item"), ("lib.|Id", "A.kt#typealias |Id")],
    );
    check(&files, "package app\nimport absent.Item\nfun f(x: Item) = x", &[("x: |Item", "External")]);
}

#[test]
fn bindings_begin_after_the_initializer_and_end_with_the_block() {
    let source = r#"fun f(x: Int, items: List<Pair<Int,Int>>) {
 val x = x + 1
 for ((k, v) in items) { val (a, _) = pair(k, v); print("$a ${x}") }
 print(k)
 val y = when (val z = x) { 0 -> z; else -> try { z } catch (e: Exception) { use(e) } }
 print(z)
 items.map { (a,b) -> if (a > b) a else b }
 print(a)
}"#;
    check(
        &[],
        source,
        &[
            ("= |x +", "f(|x"),
            ("${|x", "val |x"),
            ("pair(|k", "((|k"),
            ("k, |v);", "k, |v) in"),
            ("$|a", "val (|a"),
            ("print(|k)", ""),
            ("-> |z", "val |z"),
            ("try { |z", "val |z"),
            ("use(|e", "catch (|e"),
            ("print(|z", ""),
            ("if (|a", "{ (|a"),
            ("else |b", "a,|b"),
            ("print(|a", ""),
        ],
    );
}

#[test]
fn primary_parameters_properties_accessors_and_nested_types() {
    let source = "sealed class Base<T>(seed: T, val key: T) {\n val first = seed\n init { consume(seed) }\n fun keyOf() = key\n fun hidden() = seed\n var other: T = key\n set(value) { field = value }\n inner class Child { fun f() = key }\n companion object Named { val shared = 4 }\n}\n@JvmInline value class Num(val raw: Long)\ndata class Entry(val num: Num)\nenum class Kind { A, B }\nobject Registry { val current: Entry? = null }";
    check(
        &[],
        source,
        &[
            ("seed: |T", "Base<|T"),
            ("first = |seed", "Base<T>(|seed"),
            ("consume(|seed", "Base<T>(|seed"),
            ("keyOf() = |key", "val |key"),
            ("hidden() = |seed", ""),
            ("field = |value", "set(|value"),
            ("f() = |key", "val |key"),
            ("num: |Num", "class |Num"),
            ("current: |Entry", "class |Entry"),
        ],
    );
}

#[test]
fn calls_labels_receiver_types_and_negation() {
    let source = "class Box(val size: Int)\nfun ok(v: Int = 1) = v > 0\nfun run(a: Box, block: Box.(x: Int) -> Unit) {\n val b = Box(size = 1)\n val result = !ok(v = 2) && !a.ok(3)\n block(b, 2)\n print(b.size)\n}";
    check(
        &[],
        source,
        &[
            ("block: |Box", "class |Box"),
            ("= |Box(", "class |Box"),
            ("Box(|size =", "val |size"),
            ("!|ok(", "fun |ok"),
            ("ok(|v =", "ok(|v:"),
            ("!|a.", "run(|a:"),
            ("a.|ok", ""),
            ("|block(b", "|block:"),
            ("b.|size", "val |size"),
        ],
    );
}

#[test]
fn kdoc_reads_the_documented_signature_and_import_aliases_but_not_prose() {
    let source =
        "package app\nimport lib.Entry as E\n/** [arg] [E] [T] and prose arg. */\nfun <T> read(arg: E, other: T) = arg";
    check(
        &[("Lib.kt", "package lib\nclass Entry")],
        source,
        &[("[|arg]", "read(|arg"), ("[|E]", "Lib.kt#class |Entry"), ("[|T]", "fun <|T")],
    );
    let g = Fixture::new(&[("Use.kt", source)]).now();
    assert!(ask(&g, "Use.kt", source, "prose |arg").is_empty());
}

#[test]
fn backticks_delegation_annotation_targets_and_local_type_parameters() {
    let source = "annotation class Mark\ninterface Shape\nclass Wrap<T: Shape>(s: T) : Shape by s {\n @get:Mark val `when` by lazy { 1 }\n fun <T> use(v: T) = `when`\n}";
    check(
        &[],
        source,
        &[
            ("get:|Mark", "class |Mark"),
            (": |Shape by", "interface |Shape"),
            ("by |s {", "(|s:"),
            ("v: |T", "fun <|T"),
            ("= |`when`", "val |`when`"),
        ],
    );
}

#[test]
fn source_set_members_and_constructor_properties_follow_the_receiver() {
    let common = ("lib/src/commonMain/kotlin/Sink.kt", "package o\nexpect class Sink { fun write(n: Int): Int }");
    let native = ("lib/src/nativeMain/kotlin/Sink.kt", "package o\nactual class Sink(private val size: Int) { actual fun write(n: Int) = size - n }");
    let jvm = ("lib/src/jvmMain/kotlin/Sink.kt", "package o\nactual class Sink(private val size: Int) { actual fun write(n: Int) = size + n }");
    let caller = ("lib/src/nativeMain/kotlin/Use.kt", "package o\nfun use(s: Sink) = s.write(1)");
    let files = [common, jvm, native, caller];
    let mut project = Fixture::new(&files);
    for (path, src) in [native, jvm] {
        let now = project.now();
        assert_eq!(ask(&now, path, src, "= |size")[0], ask(&now, path, src, "val |size")[0]);
        assert!(ask(&now, path, src, "= |size")[0].starts_with(path));
    }
    for target in [native, common, native] {
        let now = project.now();
        for quote in [": |Sink", "s.|write"] {
            let answer = ask(&now, caller.0, caller.1, quote);
            assert!(answer[0].starts_with(target.0), "{quote}: {answer:?}");
        }
        let (restored, stale) = reopen(&project, &kept(&now));
        assert!(stale.is_empty());
        assert_eq!(everything(&restored), everything(&project.fresh()));
        project.edit(native.0, (target == common).then_some(native.1));
    }
}

#[test]
fn source_set_intermediate_actuals_and_equal_distance_ties() {
    let shared = ("src/commonMain/kotlin/B.kt", "package o\nexpect class B");
    let middle = ("src/nonJvmMain/kotlin/B.kt", "package o\nactual class B { internal var size = 0\n fun ok() = size >= 1\n fun me(): B = this }");
    let jvm = ("src/jvmMain/kotlin/B.kt", "package o\nactual class B { var size = 0 }");
    let caller = ("src/jsMain/kotlin/Use.kt", "package o\nfun use(x: B) = x.size");
    super::likely::check(&[shared, jvm, middle], &[("= |size >=", "", "internal var |size"), ("me(): |B", "", "actual class |B { internal")]);
    super::likely::check(&[shared, jvm, middle, caller], &[(": |B", "", "actual class |B { internal"), ("x.|size", "", "internal var |size")]);
    let peer = ("src/nonAndroidMain/kotlin/B.kt", "package o\nactual class B { val size = 1 }");
    for files in [[shared, middle, peer, caller], [shared, peer, middle, caller]] {
        super::likely::check(&files, &[(": |B", "likely", "actual class |B { val"), ("x.|size", "likely", "val |size")]);
        let g = Fixture::new(&files).now();
        let target = declared_in(&g, peer.0, peer.1, "class |B");
        assert!(!references(&g, target, Purpose::Read, 1).is_complete());
        assert!(!rename_references(&g, target, "C", 1).is_complete());
    }
}
#[test]
fn common_and_platform_declarations_have_one_read_list_but_open_the_nearest_side() {
    let common = "package p\nexpect class Clock";
    let actual = "package p\nactual class Clock";
    let use_it = "package p\nfun tick(c: Clock) = c";
    let name = "src/commonMain/kotlin/Clock.kt";
    let jvm = "src/jvmMain/kotlin/Clock.kt";
    let caller = "src/jvmMain/kotlin/Use.kt";
    let shared = "src/commonMain/kotlin/Use.kt";
    let mut p = Fixture::new(&[
        (name, common),
        (jvm, actual),
        (caller, use_it),
        (shared, use_it),
        ("src/jsMain/kotlin/Clock.kt", actual),
    ]);
    let compare = |p: &Fixture| {
        let expected = everything(&p.fresh());
        assert_eq!(everything(&p.now()), expected);
        let (restored, stale) = reopen(p, &kept(&p.now()));
        assert!(stale.is_empty());
        assert_eq!(everything(&restored), expected);
    };
    compare(&p);
    assert!(ask(&p.now(), caller, use_it, ": |Clock")[0].starts_with(jvm));
    assert!(ask(&p.now(), shared, use_it, ": |Clock")[0].starts_with(name));
    for (path, text) in [(name, common), (jvm, actual)] {
        let sites = uses_of(&p.now(), path, text, "class |Clock", Purpose::Read);
        for here in [caller, shared] {
            assert!(sites.iter().any(|s| s.starts_with(here)), "{sites:?}");
        }
    }
    p.edit(jvm, Some("package p\nactual class Other"));
    compare(&p);
    p.edit(jvm, Some(actual));
    compare(&p);
    p.rename(jvm, "src/linuxMain/kotlin/Clock.kt");
    compare(&p);
    p.rename("src/linuxMain/kotlin/Clock.kt", jvm);
    compare(&p);
    p.edit(jvm, None);
    compare(&p);
    p.edit(jvm, Some(actual));
    compare(&p);
}

#[test]
fn iteration_and_lambda_bindings_shadow_only_in_their_body() {
    let text = "fun walk(item: Int, values: List<Int>) {\n for (item in /* outer */ item.items) { println(item) }\n values.map { value -> var value = value; use(value) }\n val field = item; use(field)\n}";
    check(
        &[],
        text,
        &[
            ("outer */ |item", "walk(|item"),
            ("println(|item", "for (|item"),
            (" = |value;", "{ |value ->"),
            ("use(|value", "var |value"),
            ("use(|field", "val |field"),
        ],
    );
}

#[test]
fn a_non_callable_variable_does_not_answer_a_call() {
    let text = "class Writer { fun value(value: Int): Int = value(value) }";
    check(&[], text, &[("= |value(", "fun |value"), ("= value(|value", "fun value(|value")]);
}

#[test]
fn documentation_prefers_its_own_overload_and_skips_code_spans() {
    let text = "fun size() = 0\n/** [size] uses [x], not `data[x]`. */\nfun size(x: Int) = x";
    check(&[], text, &[("[|size]", "fun |size(x"), ("[|x]", "size(|x")]);
    let g = Fixture::new(&[("Use.kt", text)]).now();
    assert!(ask(&g, "Use.kt", text, "data[|x]").is_empty());
}

#[test]
fn a_link_on_a_statement_uses_the_enclosing_scope() {
    let text = "class Page\nfun routes() {\n /** Show [Page]. */\n get<Page> { }\n}";
    check(&[], text, &[("[|Page]", "class |Page"), ("get<|Page", "class |Page")]);
}

#[test]
fn companion_imports_and_generic_calls_with_trailing_blocks() {
    let lib = "package lib\nclass Key { companion object { fun make() = Key() } }";
    let text = "import lib.Key\nimport lib.Key.Companion.make\nfun call() { get<Key> { make() } }";
    check(
        &[("Lib.kt", lib)],
        text,
        &[
            ("Key.|Companion", "Lib.kt#class |Key"),
            ("Companion.|make", "Lib.kt#fun |make"),
            ("get<|Key", "Lib.kt#class |Key"),
        ],
    );
}

#[test]
fn an_unread_base_does_not_hide_a_package_function() {
    let text = "fun run() = 0\nclass Example : Unknown() { fun f() = run() }";
    super::likely::check(&[("Use.kt", text)], &[("f() = |run", "likely", "fun |run")]);
    let g = Fixture::new(&[("Use.kt", text)]).now();
    let target = declared_in(&g, "Use.kt", text, "fun |run");
    assert!(!references(&g, target, Purpose::Read, 1).is_complete());
}

#[test]
fn expect_overloads_match_by_signature_not_position() {
    let common = "package kit\nexpect fun item(n: Int): Int\nexpect fun item(s: String): String\n/** [item] */\nexpect val count: Int\nfun c() = count";
    let actual = "package kit\n/** [item] */\nactual fun item(s: String): String { return s }\n/** [item] */\nactual fun item(n: Int): Int { return n }\nactual val count = 1\nfun j() = count";
    let shared = "src/commonMain/kotlin/Common.kt";
    let jvm = "src/jvmMain/kotlin/Api.kt";
    let g = Fixture::new(&[(shared, common), (jvm, actual)]).now();
    for (path, text) in [(shared, common), (jvm, actual)] {
        let sites = uses_of(&g, path, text, "val |count", Purpose::Read);
        assert!(sites.iter().any(|s| s.starts_with(shared)) && sites.iter().any(|s| s.starts_with(jvm)), "{sites:?}");
    }
    let sites = uses_of(&g, shared, common, "fun |item(n", Purpose::Read);
    assert!(sites.iter().any(|s| s.starts_with("src/jvmMain/kotlin/Api.kt:4:")), "{sites:?}");
    assert!(!sites.iter().any(|s| s.starts_with("src/jvmMain/kotlin/Api.kt:2:")), "{sites:?}");
}

#[test]
fn a_template_name_stops_at_its_token_and_obeys_the_string_delimiter() {
    let source = r####"class Holder {
 fun f(x: Int, y: Int, `a b`: Int) {
  print("$x.name $x$y ${x}s $ x 5$ \$x $1 $this $`a b`")
  print("""$x \$x""")
  print($$"""$x $$y $${x}""")
 }
}"####;
    check(
        &[],
        source,
        &[
            ("$|x.name", "f(|x:"),
            ("$|x$y", "f(|x:"),
            ("$x$|y", "|y: Int"),
            ("${|x}s", "f(|x:"),
            ("$|this", "class |Holder"),
            ("$|`a b`", "|`a b`:"),
            ("\"\"\"$|x \\", "f(|x:"),
            ("\\$|x\"\"\"", "f(|x:"),
            ("$$|y ", "|y: Int"),
            ("$${|x}", "f(|x:"),
        ],
    );
    let g = Fixture::new(&[("Use.kt", source)]).now();
    for text in ["$x.|name", "$ |x 5", "5|$", "\\$|x $1", "$|1", "$$\"\"\"$|x"] {
        assert!(ask(&g, "Use.kt", source, text).is_empty(), "{text}");
    }
}

#[test]
fn receiver_defaults_and_implicit_lambda_parameters_are_not_outer_bindings() {
    let source =
        "val size = 5\nfun ByteArray.take(n: Int = size) = n\nfun run(it: Int, n: Int) = values.map { it + n }";
    check(&[], source, &[("= |size)", "External"), ("= |n\nfun", "take(|n"), ("{ |it", ""), ("+ |n", "Int, |n")]);
}

#[test]
fn a_receiver_default_cannot_take_a_member_from_the_enclosing_class() {
    let source = "class Outer { val size = 5\n fun ByteArray.first(n: Int = size) = n }";
    check(&[], source, &[("= |size)", "External"), ("= |n }", "first(|n")]);
}

#[test]
fn ordinary_types_precede_defaults_but_a_missing_import_is_not_a_default() {
    let lib = [("K.kt", "package kotlin\nclass Width"), ("Mine.kt", "package app\nclass Width")];
    check(&lib, "package app\nfun own(x: Width) = x", &[("x: |Width", "Mine.kt#class |Width")]);
    check(&lib, "package user\nfun fallback(x: Width) = x", &[("x: |Width", "K.kt#class |Width")]);
    check(&lib, "package user\nimport absent.Width\nfun blocked(x: Width) = x", &[("x: |Width", "External")]);
}

#[test]
fn unsupported_forms_do_not_credit_neighbors_with_the_same_spelling() {
    for (body, at) in [
        ("fun read(x: Any) = when (x) { is A if name -> 1; else -> 2 }", "if |name"),
        ("context(name: A) fun read() = name", "= |name"),
        ("val data: List<Int>\n field = name()", "= |name"),
    ] {
        let source = format!("val name = 1\n{body}");
        check(&[], &source, &[(at, "")]);
    }
    let loop_body = "val name = 1\nfun read(flag: Boolean) { if(flag) for(name in items)\n println(name) }";
    check(&[], loop_body, &[("println(|name", "for(|name")]);
}

#[test]
fn a_documented_parameter_shadows_the_function_and_other_links_show_overloads() {
    let source =
        "class A {\n val size = 1\n fun size() = 1\n /** [value] and [size] */\n fun value(value: Int) = value\n}";
    check(&[], source, &[("[|value]", "value(|value:"), ("[|size]", "fun |size()")]);
}

#[test]
fn a_platform_extra_member_is_not_an_import_in_common_code() {
    let shared = "src/commonMain/kotlin/Lib.kt";
    let jvm = "src/jvmMain/kotlin/Lib.kt";
    let caller = "src/commonMain/kotlin/Use.kt";
    let text = "import lib.A.Companion.make";
    let mut p=Fixture::new(&[
        (shared,"package lib\nexpect class A { companion object { fun make(): A } }"),
        (jvm,"package lib\nactual class A { actual companion object { actual fun make() = A()\n fun make(n: Int) = A() } }"),
        (caller,text),
    ]);
    assert!(ask(&p.now(), caller, text, "Companion.|make")[0].starts_with(shared));
    p.edit(shared, None);
    assert!(ask(&p.now(), caller, text, "Companion.|make")[0].starts_with("Unresolved"));
    assert_eq!(everything(&p.now()), everything(&p.fresh()));
}

#[test]
fn a_truncated_identifier_cannot_name_the_shorter_declaration() {
    let source = "import lib.Cafe\u{301}\nfun run() = Cafe\u{301}()";
    check(&[("Lib.kt", "package lib\nclass Cafe")], source, &[("lib.|Cafe", ""), ("= |Cafe", "")]);
}

#[test]
fn file_facades_are_import_dependencies_not_source_declarations() {
    let file = "package lib\nfun make() = 1";
    let named = "@file:JvmName(\"Tools\")\npackage lib\nfun make() = 1";
    let client = "import lib.FactoryKt;\nimport static lib.Tools.make;\nimport lib.OtherKt;\nclass Use {}";
    let mut p = Fixture::new(&[("factory.kt", file), ("Other.kt", "package lib\nclass Other"), ("Use.java", client)]);
    let check = |p: &Fixture, at: usize| {
        use super::support::file_id;
        use crate::engine::resolve::ImportTarget;
        let now = p.now();
        let lines = everything(&now);
        let mut expected = [ImportTarget::Missing; 3];
        expected[at] = ImportTarget::File(file_id(&now, "factory.kt"));
        assert_eq!(now.imports(file_id(&now, "Use.java")).unwrap().targets.as_ref(), &expected);
        assert_eq!(lines, everything(&p.fresh()));
        let (restored, stale) = reopen(p, &kept(&now));
        assert!(stale.is_empty());
        assert_eq!(lines, everything(&restored));
    };
    check(&p, 0);
    p.edit("factory.kt", Some(named));
    check(&p, 1);
}

#[test]
fn member_precedes_extension_and_nearer_extension_precedes_star() {
    let files = [("Lib.kt", "package lib\nopen class Base { fun show(n: Int) = n }\nclass Child : Base()\nfun Base.show(n: Int) = 0\nfun Base.save() = 1"), ("Tools.kt", "package tools\nimport lib.Base\nfun Base.save() = 2\nval Base.total: Int get() = show(1)")];
    let source = "package app\nimport lib.*\nimport tools.save\nimport tools.total as amount\nfun f(x: Child) { x.show(3); x.save(); print(x.amount) }";
    check(
        &files,
        source,
        &[("x.|show", "Lib.kt#fun |show"), ("x.|save", "Tools.kt#Base.|save"), ("x.|amount", "Tools.kt#Base.|total")],
    );
    let text = "package app\nimport lib.*\nfun f(x: Child) { fun Child.save() = 3\n x.save() }";
    check(&files, text, &[("x.|save", "Child.|save")]);
}

#[test]
fn labels_defaults_and_overloads_select_the_same_function_and_result() {
    let text="class A(val first: Int)\nclass B(val second: Int)\nfun choose(value: Int, tag: Int = 0) = A(value)\nfun choose(value: String) = B(1)\nfun f() { val a = choose(tag = 3, value = 2); val b = choose(\"b\"); print(a.first + b.second) }";
    check(
        &[],
        text,
        &[
            ("a = |choose", "fun |choose(value: Int"),
            ("3, |value =", "choose(|value: Int"),
            ("b = |choose", "fun |choose(value: String"),
            ("a.|first", "val |first"),
            ("b.|second", "val |second"),
        ],
    );
}

#[test]
fn receiver_and_lambda_results_keep_their_owners() {
    let text = "class Box(val key: Int) { fun copy() = this }\nfun Box.runIt(block: Box.() -> Box) = block()\nfun f(b: Box) { val first = b.let { it.copy() }; val second = with(b) { copy() }; b.runIt { copy() }; b.run { key }; b.apply { key }.also { value -> print(value.key) }; b.use { it.key }; print(first.key + second.key) }";
    check(
        &[],
        text,
        &[
            ("it.|copy", "fun |copy"),
            ("with(b) { |copy", "fun |copy"),
            ("runIt { |copy", "fun |copy"),
            ("run { |key", "val |key"),
            ("apply { |key", "val |key"),
            ("value.|key", "val |key"),
            ("it.|key", "val |key"),
            ("first.|key", "val |key"),
            ("second.|key", "val |key"),
        ],
    );
}

#[test]
fn implicit_receivers_negation_and_qualified_this_are_not_the_same() {
    let text = "class A(val key: Int) { fun f(b: B) = b.run { key + this@A.key } }\nclass B(val key: Int) { fun ok(n: Int) = true }\nfun B.f() = !ok(1) && !this.ok(2)";
    check(
        &[],
        text,
        &[("run { |key", "B(val |key"), ("@A.|key", "A(val |key"), ("!|ok", "fun |ok"), ("this.|ok", "fun |ok")],
    );
}

#[test]
fn companion_and_invoke_give_the_result_of_their_call() {
    let text="class Box(val n: Int) { companion object Factory { fun make() = Box(7) }\n operator fun invoke() = this }\nfun f(b: Box) = Box.make().n + b().n";
    check(&[], text, &[("Box.|make", "fun |make"), ("make().|n", "val |n"), ("+ |b()", "f(|b"), ("b().|n", "val |n")]);
}

#[test]
fn collection_elements_come_from_the_written_type_in_a_report() {
    // Mutable collections hold pending rows; a lazy sequence and pairs supply the exported rows.
    let text = r#"class Row(val cost: Int)
class Key(val cost: Int)
fun report(rows: MutableList<Row>, seen: MutableSet<Key>, byKey: MutableMap<Key,Row>,
           ordered: Sequence<Row>, pair: Pair<Key,Row>) {
    val (key, value) = pair
    print(rows[0].cost + seen.first().cost + byKey[key]!!.cost + ordered.first().cost + value.cost)
}"#;
    check(
        &[],
        text,
        &[
            ("rows[0].|cost", "Row(val |cost"),
            ("seen.first().|cost", "Key(val |cost"),
            ("byKey[key]!!.|cost", "Row(val |cost"),
            ("ordered.first().|cost", "Row(val |cost"),
            ("value.|cost", "Row(val |cost"),
        ],
    );
}
#[test]
fn collections_need_written_elements_and_a_var_can_change() {
    let text = "class Item(val code: Int)\nfun run(items: List<Item>) { for (x in items) print(x.code); items.forEach { print(it.code) }; print(items.first().code + items[0].code); val a = mutableListOf(Item(0)); print(a[0].code); var b = Item(0); b = other(); print(b.code) }";
    check(
        &[],
        text,
        &[
            ("x.|code", "val |code"),
            ("it.|code", "val |code"),
            ("first().|code", "val |code"),
            ("items[0].|code", "val |code"),
            ("a[0].|code", ""),
            ("b.|code", ""),
        ],
    );
}

#[test]
fn casts_follow_control_flow_and_stop_at_unstable_writes() {
    let text="class Ready(val quote: Int)\nfun f(x: Any, y: Any, z: Any) { if (x is Ready) print(x.quote); print(x.quote); when (y) { is Ready -> print(y.quote); else -> return }; require(z is Ready); print(z.quote); if (x !is Ready) return; use(x.quote) }\nfun changed() { var r: Any = Ready(1); if (r is Ready) { r = other(); print(r.quote) } }";
    check(
        &[],
        text,
        &[
            ("Ready) print(x.|quote", "val |quote"),
            ("; print(x.|quote", ""),
            ("print(y.|quote", "val |quote"),
            ("print(z.|quote", "val |quote"),
            ("use(x.|quote", "val |quote"),
            ("r.|quote", ""),
        ],
    );
}

#[test]
fn changing_a_factory_result_invalidates_readers_including_after_reopen() {
    let client = "package lib\nfun read() = newBox().tag";
    let mut p = Fixture::new(&[
        ("Use.kt", client),
        ("Lib.kt", "package lib\nclass A(val tag: Int)\nclass B(val tag: Int)\nfun newBox() = A(1)"),
    ]);
    for (name, line) in [("A", 2), ("B", 3)] {
        let text = format!("package lib\nclass A(val tag: Int)\nclass B(val tag: Int)\nfun newBox() = {name}(1)");
        p.edit("Lib.kt", Some(&text));
        let g = p.now();
        assert!(ask(&g, "Use.kt", client, "().|tag")[0].starts_with(&format!("Lib.kt:{line}:")));
        assert_eq!(everything(&g), everything(&p.fresh()));
        let (restored, stale) = reopen(&p, &kept(&g));
        assert!(stale.is_empty());
        assert_eq!(everything(&g), everything(&restored));
    }
}

#[test]
fn nullable_receivers_need_a_guard_or_safe_access_for_instance_members() {
    let text="class Value { fun read() = 1 }\nfun Value?.read() = 2\nfun f(x: Value?) { x.read(); x?.read(); if (x != null) x.read(); if (x == null) return; print(x.read()) }";
    check(
        &[],
        text,
        &[
            ("{ x.|read", "Value?.|read"),
            ("x?.|read", "fun |read"),
            ("null) x.|read", "fun |read"),
            ("print(x.|read", "fun |read"),
        ],
    );
}

#[test]
fn a_local_value_does_not_hide_a_method_call_after_a_test() {
    let source="class Writer { fun value(n: Int) = n\n fun value(s: String) = s\n fun write(value: Any) { when(value){ is Int -> value(value) } } }";
    check(&[], source, &[("-> |value", "fun |value(n"), ("-> value(|value", "write(|value")]);
}

#[test]
fn an_anonymous_objects_base_constructor_reads_the_outer_arguments() {
    let source =
        "open class Parent(val data: Int)\nfun f(data: Int) = object : Parent(data = data + 1) { fun answer() = data }";
    // Kotlin binds both reads to the captured parameter, not to the inherited property.
    check(&[], source, &[("Parent(|data =", "val |data"), ("data = |data", "f(|data"), ("answer() = |data", "f(|data")]);
}

#[test]
fn a_vararg_value_is_an_array_not_its_element() {
    let source = "class Entry(val size: Int)\nfun total(vararg items: Entry) = items.size + items[0].size";
    check(&[], source, &[("items.|size", ""), ("items[0].|size", "val |size")]);
}

#[test]
fn imported_extension_can_lose_on_type_arguments() {
    let lib = "package lib\nclass Cell<T>\nfun Cell<Int>.item() = 1";
    let text = "package app\nimport lib.Cell\nimport lib.item\nfun Cell<String>.item() = 2\nfun take(c: Cell<String>) = c.item()";
    check(&[("Lib.kt", lib)], text, &[("c.|item", "Cell<String>.|item")]);
}

#[test]
fn unqualified_extensions_use_the_surrounding_receiver() {
    let lib = "package lib\nclass Box(val n: Int)\nfun Box.double() = n + n";
    let text = "package app\nimport lib.*\nfun Box.test() = double()\nfun outside() = double()";
    check(&[("Lib.kt", lib)], text, &[("test() = |double", "Lib.kt#Box.|double"), ("outside() = |double", "")]);
}

#[test]
fn elvis_exit_keeps_the_survivor_and_all_reassignments_must_agree() {
    let text = "class A(val key: Int, val next: A?)\nfun f(a: A?) { val one = a ?: return; print(one.key); var p = one; p = p.next!!; print(p.key); var q = one; q = next(); print(q.key) }";
    check(&[], text, &[("one.|key", "val |key"), ("p.|key", "val |key"), ("q.|key", "")]);
}

#[test]
fn typealias_actual_replaces_the_expect_class_as_a_value_too() {
    let common = "src/commonMain/kotlin/Err.kt";
    let jvm = "src/jvmMain/kotlin/Error.kt";
    let text = "package test\nactual typealias Failure = java.io.IOException\nfun read() = Failure()";
    let g = Fixture::new(&[(common, "package test\nexpect class Failure()"), (jvm, text)]).now();
    assert_eq!(ask(&g, jvm, text, "= |Failure()"), ask(&g, jvm, text, "typealias |Failure"));
}

#[test]
fn applicability_precedes_receiver_specificity() {
    let base = "package lib\ninterface Source\nclass Plain\nclass Wrapped<T>\nfun Source.read(x: Wrapped<Int>) = 2\nfun Fast.read(x: Plain) = 3\nclass Fast : Source";
    let user = "package app\nimport lib.*\nfun use(s: Fast, x: Wrapped<Int>, y: Plain) = s.read(x) + s.read(y)";
    check(&[("Lib.kt", base)], user, &[("s.|read(x)", "Lib.kt#Source.|read"), ("s.|read(y)", "Lib.kt#Fast.|read")]);
}

#[test]
fn a_peer_package_declaration_displaces_a_star_until_removed() {
    let text = "package app\nimport lib.*\nimport outside.*\nfun read() = hit()";
    let other = ("Lib.kt", "package lib\nfun hit() = 0");
    let files = [other, ("Use.kt", text)];
    renamed(&files, 0, "fun |hit", "cost", &[(0, "fun |hit"), (1, "= |hit")]);
    let mut f = Fixture::new(&files);
    for (peer, expected) in [(Some("package app\nfun hit() = 2"), "Peer.kt"), (None, "Lib.kt")] {
        let g = f.edit("Peer.kt", peer);
        assert!(ask(&g, "Use.kt", text, "= |hit")[0].starts_with(expected));
        let fresh = everything(&f.fresh());
        assert_eq!(everything(&g), fresh);
        let (restored, stale) = reopen(&f, &kept(&g));
        assert!(stale.is_empty());
        assert_eq!(everything(&restored), fresh);
    }
    let lib = ("Lib.kt", "package lib\nclass Price\nfun price(x: Int) = x");
    check(&[lib],"package app\nimport lib.*\nimport unknown.*\nfun test(z: Unknown, p: Price) = price(1) + price(z) + price(\"bad\")",&[(": |Price","Lib.kt#class |Price"),("= |price","Lib.kt#fun |price"),("+ |price(z)",""),("+ |price(\"","")]);
}

#[test]
fn imported_companion_extension_accepts_literal_receiver() {
    let lib="package types\nclass Bytes(val data: ByteArray) { companion object { fun String.bytes() = Bytes(ByteArray(1)) } }";
    let user = "package app\nimport types.Bytes.Companion.bytes\nval data = \"abc\".bytes().data";
    check(&[("Lib.kt", lib)], user, &[(".|bytes()", "Lib.kt#String.|bytes"), ("().|data", "Lib.kt#val |data")]);
}

#[test]
fn array_index_type_selects_the_infix_overload() {
    let lib = "package types\ninfix fun Byte.and(i: Int) = i\ninfix fun Byte.and(i: Long) = i";
    let user = "package app\nimport types.and\nfun bits(b: ByteArray) = b[0] and 0xff";
    check(&[("Lib.kt", lib)], user, &[("] |and", "Lib.kt#Byte.|and(i: Int")]);
}

#[test]
fn generic_callback_can_start_a_nullable_traversal() {
    let src="class Node(val next: Node?, val key: Int)\nfun <T> Node.seek(f: (Node?, Int) -> T): T = f(this, 0)\nfun Node.scan(): Int { seek { p, i -> var p = p ?: return 0; print(p.key); p = p.next!!; print(p.key + i) }; return 1 }";
    check(&[], src, &[("{ |seek", "Node.|seek"), ("p.|next", "val |next"), ("p.|key +", "val |key")]);
}

#[test]
fn conjunction_and_trailing_check_lambda_keep_the_positive_guard() {
    let src="class Node(val key: Int)\nfun read(value: Any) { require(value is Node && value.key > 0) { \"missing\" }; print(value.key) }";
    check(&[], src, &[("&& value.|key", "val |key"), ("print(value.|key", "val |key")]);
}

#[test]
fn a_non_receiver_callback_inherits_this_but_a_receiver_lambda_hides_it() {
    let text = "class A(val first: Int) { fun f(b: B) { b.also { print(this.first) }; b.run { print(this@A.first + this.second) } } }\nclass B(val second: Int)";
    check(
        &[],
        text,
        &[
            ("print(|this.first", "class |A"),
            ("this.|first", "val |first"),
            ("print(|this@A", "class |A"),
            ("@A.|first", "val |first"),
            ("this.|second", "val |second"),
        ],
    );
}

#[test]
fn a_known_platform_base_does_not_hide_the_imported_extension() {
    let lib = "package lib\nimport app.Packet\nfun Packet.reset() = 1";
    let src="package app\nimport java.nio.channels.ByteChannel\nimport lib.reset\nabstract class Packet : ByteChannel, Cloneable { fun flush() = reset() }";
    check(&[("Lib.kt", lib)], src, &[("= |reset", "Lib.kt#Packet.|reset")]);
}

#[test]
fn a_mutable_guard_lasts_until_the_first_write_and_never_enters_a_capture() {
    let text="class A(val key: Int)\nfun f(start: Any) { var x = start; if (x is A) { print(x.key); later { x.key }; x = unknown(); print(1 + x.key) } }";
    check(&[], text, &[("print(x.|key", "val |key"), ("later { x.|key", ""), ("1 + x.|key", "")]);
}

#[test]
fn unqualified_overloads_do_not_hide_extension_arguments() {
    let text="class Item(val id: Int) { fun save(n: Int) = n }\nfun Item.save(s: String) = id\nfun f(x: Item) = x.save(1) + x.save(\"a\")";
    check(&[], text, &[("x.|save(1)", "fun |save"), ("x.|save(\"a\")", "Item.|save")]);
}

#[test]
fn captured_writes_make_even_earlier_conditional_types_unstable() {
    let text="class A(val key: Int)\nfun f(start: Any) { var x = start; if (x is A) { runJob(); print(x.key) }; register { x = other() } }";
    check(&[], text, &[("print(x.|key", "")]);
    let text="class A(val key: Int, val next: A)\nfun f(start: A) { var x = start; x = unknown(); x = x.next; print(x.key) }";
    check(&[], text, &[("= x.|next", ""), ("print(x.|key", "")]);
}

#[test]
fn nested_class_keeps_outer_types_but_not_the_outer_instance() {
    let text="class Host(val key: Int) { class Tag(val id: Int)\n class Nested { fun read(t: Tag) = t.id + key }\n inner class Inner { fun read() = key } }";
    check(&[], text, &[("t: |Tag", "class |Tag"), ("t.|id", "val |id"), ("id + |key", ""), ("= |key }", "val |key")]);
}

#[test]
fn an_unknown_argument_does_not_choose_the_nearest_extension() {
    let lib = "package lib\ninterface Input\nclass Stream : Input\nclass Box<T>\nclass Plain\nfun Stream.read(x: Plain) = 0\nfun <T> Input.read(x: Box<T>) = 1";
    let user = "package app\nimport lib.*\nfun use(s: Stream) = s.read(unavailable())";
    check(&[("Lib.kt", lib)], user, &[("s.|read", "")]);
}

fn renamed(files: &[(&str, &str)], from: usize, selected: &str, next: &str, expected: &[(usize, &str)]) {
    let g = Fixture::new(files).now();
    let (path, text) = files[from];
    let target = declared_in(&g, path, text, selected);
    let answer = rename_references(&g, target, next, 1);
    let safe = answer.is_complete() && answer.obstacles.is_empty();
    assert_eq!(safe, !expected.is_empty(), "{selected} -> {next}: {:?} {files:?}", listed_as(&g, &answer));
    if !safe {
        return;
    }
    let sites = answer.sites.iter().map(|site| (site.file, g.facts(site.file).unwrap().uses[site.at].span.start));
    let declared = std::iter::once(target).chain(answer.twins).map(|t| (t.file, t.get(&g).unwrap().span.start));
    let positions = |(file, offset)| (g.file(file).path.to_string(), offset);
    let actual: std::collections::BTreeSet<_> = sites.chain(declared).map(positions).collect();
    let desired = expected
        .iter()
        .map(|&(i, quote)| {
            let (file, src) = files[i];
            (format!("/p/{file}"), offset_of(file, src, quote))
        })
        .collect();
    assert_eq!(actual, desired, "{selected} -> {next}: {files:?}");
}

fn check_contract(files: &[(&str, &str)], declarations: &[(usize, &str)], call: (usize, &str)) {
    let g = Fixture::new(files).now();
    let edits: Vec<_> = declarations.iter().copied().chain([call]).collect();
    for &(i, quote) in declarations {
        let (path, text) = files[i];
        let read = references(&g, declared_in(&g, path, text, quote), Purpose::Read, 1);
        let expected = (declarations[0] == (i, quote)).then(|| {
            let (file, source) = files[call.0];
            (format!("/p/{file}"), offset_of(file, source, call.1))
        });
        let mut places = read.sites.iter().map(|site| {
            let start = g.facts(site.file).unwrap().uses[site.at].span.start;
            (g.file(site.file).path.to_string(), start)
        });
        assert_eq!(places.next(), expected, "{quote} {files:?}");
        assert!(places.next().is_none(), "{quote} {files:?}");
        assert!(read.is_complete(), "{quote}: {:?}", listed_as(&g, &read));
        renamed(files, i, quote, "create", &edits);
    }
}

#[test]
fn sibling_implementations_keep_one_contract_across_a_generic_neighbour() {
    let api = "interface Maker { fun make(): Int }\nfun use(m: Maker) = m.make()";
    let first = "object : Maker { override fun make() = 1 }";
    let last = "object : Maker { override fun make() = 2 }";
    let both = [(0, "fun |make"), (1, "fun |make() = 1"), (1, "fun |make() = 2")];
    for body in [
        format!("fun <T> first() = {first}\nfun <U> second() = {last}"),
        format!("fun both(b: Boolean): Maker = if (b) {first} else {last}"),
        "fun both() { class A : Maker { override fun make() = 1 }\n class B : Maker { override fun make() = 2 } }".into(),
    ] {
        check_contract(&[("Api.kt", api), ("Use.kt", &body)], &both, (0, "m.|make"));
    }
    let one = format!("fun first() = {first}");
    let two = format!("fun second() = {last}");
    let split = [(0, "fun |make"), (1, "fun |make"), (2, "fun |make")];
    check_contract(&[("Api.kt", api), ("A.kt", &one), ("B.kt", &two)], &split, (0, "m.|make"));
}

#[test]
fn sibling_implementations_in_java_and_kotlin_share_their_contract() {
    let api = "public interface Maker { int make(); default int use() { return make(); } }";
    let java = "class Factory {
        <T> Maker first() { return new Maker() { public int make() { return 1; } }; }
        <U> Maker second() { return new Maker() { public int make() { return 2; } }; }
    }";
    let kotlin = "fun third() = object : Maker { override fun make() = 3 }";
    let declarations = [(0, "int |make"), (1, "int |make() { return 1"), (1, "int |make() { return 2"), (2, "fun |make")];
    check_contract(&[("Maker.java", api), ("Factory.java", java), ("Use.kt", kotlin)], &declarations, (0, "return |make"));
}

#[test]
fn everyday_enum_implementations_and_their_entry_bodies_rename_from_the_interface() {
    let java = "interface Rate { int fee(); default int total() { return fee(); } }
        enum Status implements Rate { PAID { public int fee(){return 7;} }, OPEN; public int fee(){return 8;} }";
    let methods = [(0, "Rate { int |fee"), (0, "int |fee(){return 7"), (0, "int |fee(){return 8")];
    check_contract(&[("Use.java", java)], &methods, (0, "return |fee"));
    let kt = "interface Rate { fun fee(): Int; fun total() = fee() }\n\
        enum class Status : Rate { PAID { override fun fee() = 7 }, OPEN; override fun fee() = 8 }";
    let methods = [(0, "Rate { fun |fee"), (0, "fun |fee() = 7"), (0, "fun |fee() = 8")];
    check_contract(&[("Use.kt", kt)], &methods, (0, "total() = |fee"));
}

#[test]
fn sibling_implementations_in_enum_bodies_are_not_independent_methods() {
    let java = "enum Size { A { int make() { return 1; } }, B { int make() { return 2; } }; abstract int make(); int use(){return make();} }";
    let methods = [(0, "abstract int |make"), (0, "int |make() { return 1"), (0, "int |make() { return 2")];
    check_contract(&[("Size.java", java)], &methods, (0, "return |make"));
    let kotlin = "enum class Size { A { override fun make() = 1 }, B { override fun make() = 2 };\n abstract fun make(): Int\n fun use() = make() }";
    let methods = [(0, "abstract fun |make"), (0, "fun |make() = 1"), (0, "fun |make() = 2")];
    check_contract(&[("Size.kt", kotlin)], &methods, (0, "use() = |make"));
}

#[test]
fn receiver_neighbours_do_not_change_an_override() {
    for neighbour in ["fun Row.other() = 3", "fun <T> T.other() = 3", "val <T> List<T>.other get() = 3"] {
        let source = format!("class Row\ninterface Api {{ fun make(): Int }}\nclass Body : Api {{\n {neighbour}\n override fun make() = 7\n {}\n}}\nfun use(a: Api) = a.make()", neighbour.replace("other", "after"));
        let methods = [(0, "fun |make"), (0, "override fun |make")];
        check_contract(&[("Use.kt", &source)], &methods, (0, "a.|make"));
    }
}

#[test]
fn rename_links_a_whole_contract_but_not_a_same_arity_overload() {
    let files=[("Api.kt","package lib\ninterface Api<T> { fun fee(n: T): Int }\nabstract class Mid : Api<String> { abstract override fun fee(n: String): Int }") ,("Impl.kt","package lib\nclass Quote : Mid() { override fun fee(n: String) = 7\n fun fee(n: Int) = n }\nfun bill(api: Api<String>, q: Quote) = api.fee(\"s\") + q.fee(\"s\") + q.fee(2)")];
    let sites =
        [(0, "fun |fee(n: T"), (0, "override fun |fee"), (1, "override fun |fee"), (1, "api.|fee"), (1, "q.|fee(\"s")];
    for &(file, quote) in &sites[..3] {
        renamed(&files, file, quote, "cost", &sites);
    }
}

#[test]
fn rename_property_includes_constructor_label_and_interface_not_backing_field() {
    let text="interface Has { val size: Int }\nclass Crate(override val size: Int): Has\nfun read(x: Has) = x.size + Crate(size = 1).size";
    renamed(
        &[("Use.kt", text)],
        0,
        "val |size",
        "length",
        &[(0, "val |size"), (0, "override val |size"), (0, "x.|size"), (0, "Crate(|size"), (0, ").|size")],
    );
    let text = "class Rates { var fee = 0\n get() = field\n set(n) { field = n }\n fun total() = fee }";
    renamed(&[("Use.kt", text)], 0, "var |fee", "cost", &[(0, "var |fee"), (0, "= |fee")]);
    renamed(&[("Use.kt", text)], 0, "var |fee", "field", &[]);
}

#[test]
fn rename_expects_all_platforms_and_their_uses() {
    let common = "package kit\nexpect fun fee(): Int\nfun a() = fee()";
    let actual = "package kit\nactual fun fee() = 7\nfun b() = fee()";
    let files = [
        ("src/commonMain/kotlin/Price.kt", common),
        ("src/androidMain/kotlin/Price.kt", actual),
        ("src/jvmMain/kotlin/Price.kt", actual),
    ];
    let sites = [(0, "fun |fee"), (1, "fun |fee"), (2, "fun |fee"), (0, "= |fee"), (1, "= |fee"), (2, "= |fee")];
    for i in 0..3 {
        renamed(&files, i, "fun |fee", "cost", &sites);
    }
    renamed(&files[..1], 0, "fun |fee", "cost", &[]);
}

#[test]
fn imported_names_in_property_and_constructor_scopes_keep_their_uses() {
    let text = "package p
import p.State.READY

enum class State { READY, DONE }
open class Parent(s: State)
class C(s: State = READY) : Parent(READY) {
    val x = READY
    init { println(READY) }
    val y by lazy { READY }
    val z get() = READY
    object O { val a = READY }
    companion object { val b = READY }
    class Nested { val c = READY }
}";
    let sites = [
        "State.|READY", "State = |READY", "Parent(|READY", "x = |READY", "println(|READY",
        "lazy { |READY", "get() = |READY", "a = |READY", "b = |READY", "c = |READY",
    ];
    let target = "State { |READY";
    check(&[], text, &sites.map(|site| (site, target)));
    let edits: Vec<_> = [target].into_iter().chain(sites).map(|s| (0, s)).collect();
    renamed(&[("Use.kt", text)], 0, target, "WAIT", &edits);
}

#[test]
fn imported_names_from_a_star_belong_to_the_class_not_an_instance() {
    let lib = "package p
enum class State { READY, DONE; class Child; fun read() = READY }
object Registry { val hidden = 0 }
class Api { class Child; val instance = 0 }";
    let text = "import p.State.*
class C { val c: Child = Child(); val x = READY }
fun f() = read()";
    check(&[("Lib.kt", lib)], text, &[
        ("= |READY", "Lib.kt#State { |READY"), (": |Child", "Lib.kt#class |Child"),
        ("= |Child", "Lib.kt#class |Child"), ("= |read", ""),
    ]);
    let illegal = "import p.Registry.*\nimport p.Api.*\nfun f() = hidden + instance";
    check(&[("Lib.kt", lib)], illegal, &[("= |hidden", ""), ("+ |instance", "")]);
    let api = "package javaapi; public class Sources {
        public static int answer; public static int read() { return answer; }
        public static class Child {} public int instance;
    }";
    let text = "import javaapi.Sources.*
val a: Child = Child()
fun f() = answer + read() + instance";
    check(&[("Sources.java", api)], text, &[
        (": |Child", "Sources.java#class |Child"), ("= |answer", "Sources.java#int |answer"),
        ("+ |read", "Sources.java#int |read"), ("+ |instance", ""),
    ]);

    let use_star = "import p.State.*\nval x = READY";
    renamed(&[("Lib.kt", lib), ("Use.kt", use_star)], 0, "State { |READY", "WAIT",
        &[(0, "State { |READY"), (0, "= |READY"), (1, "= |READY")]);
}


#[test]
fn imported_names_retain_their_owner_in_a_field_initializer() {
    let text = "package p

import p.State.READY

enum class State { READY, DONE }
class C { val x = READY }";
    check(&[], text, &[("x = |READY", "State { |READY")]);
    renamed(&[("Use.kt", text)], 0, "State { |READY", "WAIT", &[
        (0, "State { |READY"), (0, "State.|READY"), (0, "x = |READY"),
    ]);
}

#[test]
fn member_lookup_scheduler_object_override() {
    let source = r#"interface Scheduler { fun execute(task: () -> Unit) }
object DefaultScheduler : Scheduler { override fun execute(task: () -> Unit) { task() } }
fun query() { DefaultScheduler.execute {} }
"#;
    check(&[], source, &[("DefaultScheduler.|execute", "override fun |execute")]);
}

#[test]
fn member_lookup_companion_annotation() {
    let source = r#"class Holder {
  companion object { annotation class State }
  @State var value = 7
}
"#;
    check(&[], source, &[("@|State", "annotation class |State")]);
}

#[test]
fn member_lookup_invoke_generic_property() {
    let source = r#"import external.Parent
open class Child<in A, B>(private val transform: (A?) -> B?) : Parent<B>() {
  private var last: A? = null
  fun update() { postValue(transform(last)) }
}
"#;
    check(&[], source, &[("postValue(|transform", "private val |transform"), ("transform(|last", "var |last")]);
}

#[test]
fn member_lookup_inside_an_input_stream_sees_the_actual_close() {
    let common = "expect interface Closeable { fun close() }
interface Source : Closeable { override fun close() }
expect sealed interface BufferedSource : Source
internal expect class RealBufferedSource : BufferedSource { override fun close() }";
    let actual = r#"import java.io.InputStream
import java.nio.channels.ReadableByteChannel
actual typealias Closeable = java.io.Closeable
actual sealed interface BufferedSource : Source, ReadableByteChannel
internal actual class RealBufferedSource : BufferedSource {
    fun stream() = object : InputStream() {
        override fun read() = 0
        override fun close() = this@RealBufferedSource.close()
    }
    actual override fun close(): Unit = Unit
}"#;
    let file = "src/jvmMain/kotlin/RealBufferedSource.kt";
    let files = [("src/commonMain/kotlin/Source.kt", common), (file, actual)];
    let g = Fixture::new(&files).now();
    assert_eq!(ask(&g, file, actual, "@RealBufferedSource.|close"), ask(&g, file, actual, "actual override fun |close"));
}


#[test]
fn labels_follow_the_override_but_a_parameter_cannot_leave_the_contract_alone() {
    let api = r#"interface Task<P, R> {
    operator fun invoke(parameters: P): R
    fun execute(parameters: P, limit: Int = 1): R
}
abstract class UseCase<P, R> : Task<P, R> {
    abstract override operator fun invoke(parameters: P): R
}
class Load : UseCase<Int, String>() {
    override operator fun invoke(parameters: Int): String = ""
    override fun execute(parameters: Int, limit: Int): String = ""
}"#;
    let text = "fun go(load: Load, task: Task<Int, String>) {
    load(parameters = 1)
    load.invoke(parameters = 2)
    load.execute(parameters = 3)
    load.execute(parameters = 4, limit = 5)
    task(parameters = 6)
    task.execute(parameters = 7)
}";
    check(&[("Api.kt", api)], text, &[
        ("load(|parameters", "Api.kt#invoke(|parameters: Int"),
        ("load.invoke(|parameters", "Api.kt#invoke(|parameters: Int"),
        ("load.execute(|parameters = 3", "Api.kt#execute(|parameters: Int"),
        ("load.execute(|parameters = 4", "Api.kt#execute(|parameters: Int"),
        ("4, |limit", "Api.kt#Int, |limit: Int"),
        ("task(|parameters", "Api.kt#invoke(|parameters: P"),
        ("task.execute(|parameters", "Api.kt#execute(|parameters: P"),
    ]);
    let files = [("Api.kt", api), ("Use.kt", text)];
    for marker in ["invoke(|parameters: P", "invoke(|parameters: Int", "execute(|parameters: P", "execute(|parameters: Int"] {
        renamed(&files, 0, marker, "input", &[]);
    }
}

#[test]
fn labels_of_callable_values_follow_the_signature_not_the_variable_name() {
    let api = "class Load { operator fun invoke(par: Int) = par }";
    let use_site = "class Client(val load: Load) {
        fun run() = load(par = 2) + this.load(par = 3)
    }
    fun go(client: Client, f: (par: Int) -> Int) = client.load(par = 1) + f(par = 4)";
    check(&[("Api.kt", api)], use_site, &[
        ("load(|par = 2", "Api.kt#invoke(|par"), ("load(|par = 3", "Api.kt#invoke(|par"),
        ("load(|par = 1", "Api.kt#invoke(|par"), ("f(|par = 4", ""),
    ]);
    let valid = use_site.split(" + f(").next().unwrap();
    renamed(&[("Api.kt", api), ("Use.kt", valid)], 0, "invoke(|par", "size", &[
        (0, "invoke(|par"), (0, "= |par"), (1, "load(|par = 2"), (1, "load(|par = 3"), (1, "load(|par = 1"),
    ]);
}

#[test]
fn labels_of_unknown_values_could_name_any_invoke_parameter() {
    let api = "class Load { operator fun invoke(par: Int) = par }
class Other { fun read(par: Int) = par }";
    let text = "fun go(load: Missing) = load(par = 1)";
    let files = [("Api.kt", api), ("Use.kt", text)];
    let g = Fixture::new(&files).now();
    let complete = |at| references(&g, declared_in(&g, "Api.kt", api, at), Purpose::Read, 1).is_complete();
    assert!(!complete("invoke(|par"));
    assert!(complete("read(|par"));
    renamed(&files, 0, "invoke(|par", "x", &[]);
}

#[test]
fn a_platform_signature_cannot_rename_one_parameter_in_isolation() {
    let files = [
        ("src/commonMain/kotlin/Api.kt", "expect class Api(size: Int) { fun send(text: String) }\nexpect fun read(key: Int): Int"),
        ("src/jvmMain/kotlin/Api.kt", "actual class Api actual constructor(size: Int) {\n actual fun send(text: String) {}\n fun local(arg: Int) = arg\n}\nactual fun read(key: Int) = key"),
    ];
    for i in 0..2 {
        for param in ["|size: Int", "|text: String", "|key: Int"] {
            renamed(&files, i, param, "fresh", &[]);
        }
    }
    renamed(&files, 1, "|arg: Int", "fresh", &[(1, "|arg: Int"), (1, "= |arg")]);
}

#[test]
fn rename_tracks_imported_names_but_not_a_local_alias() {
    let lib = "package lib\nclass Quote\ntypealias Rate = Quote\n/** [fee] */\nfun fee() = 7";
    let app = "package app\nimport lib.fee as local\nimport lib.Rate\nfun read(x: Rate) = local()";
    let files = [("Lib.kt", lib), ("App.kt", app)];
    renamed(&files, 0, "fun |fee", "cost", &[(0, "fun |fee"), (0, "[|fee"), (1, "lib.|fee")]);
    renamed(&files, 0, "typealias |Rate", "Price", &[(0, "typealias |Rate"), (1, "lib.|Rate"), (1, ": |Rate")]);
    let same = "package app\nimport lib.fee as fee\nfun f() = fee()";
    renamed(
        &[("Lib.kt", lib), ("Same.kt", same)],
        0,
        "fun |fee",
        "cost",
        &[(0, "fun |fee"), (0, "[|fee"), (1, "lib.|fee")],
    );
}

#[test]
fn rename_call_forms_preserve_implicit_protocols_and_avoid_capture() {
    let text="class Quote { fun rival() = 2\n operator fun invoke() = 5\n operator fun plus(n: Int) = n }\ninfix fun Quote.fee(n: Int) = n\nfun read(q: Quote) = (q fee 2) + q() + (q + 1)";
    let files = [("Use.kt", text)];
    renamed(&files, 0, "fun |invoke", "take", &[]);
    renamed(&files, 0, "fun |plus", "take", &[]);
    renamed(&files, 0, "Quote.|fee", "cost", &[(0, "Quote.|fee"), (0, "q |fee")]);
    let text = "class Quote { fun rival() = 2 }\nfun Quote.fee() = 7\nfun use(q: Quote) = q.fee()";
    renamed(&[("Use.kt", text)], 0, "Quote.|fee", "rival", &[]);
    let text = "class Quote { fun fee() = 7 }\nfun Quote.rival() = 2\nfun use(q: Quote) = q.rival()";
    renamed(&[("Use.kt", text)], 0, "fun |fee", "rival", &[]);
    let text = "class Quote { fun fee() = 7\n fun sum(cost: Int) = fee() + cost }";
    renamed(&[("Use.kt", text)], 0, "fun |fee", "cost", &[]);
}

#[test]
fn rename_data_property_keeps_positional_component_and_copy_names() {
    let text = "data class Quote(val fee: Int)\nfun total(q: Quote) = q.copy(fee = 7).component1() + Quote(fee=3).fee";
    renamed(
        &[("Use.kt", text)],
        0,
        "val |fee",
        "cost",
        &[(0, "val |fee"), (0, "copy(|fee"), (0, "Quote(|fee"), (0, ").|fee")],
    );
}

#[test]
fn rename_distinguishes_wire_names_from_written_keys_and_routes() {
    for (ty, annotation) in [
        ("Serializable", "SerialName"),
        ("JsonIgnoreProperties", "JsonProperty"),
        ("JsonClass", "Json"),
        ("Entity", "ColumnInfo"),
        ("Entity", "Column"),
    ] {
        let input = format!("@{ty} class Row(val cost: Int, @{annotation}(name = \"key\") val fee: Int)");
        renamed(&[("Use.kt", &input)], 0, "val |cost", "sum", &[]);
        renamed(&[("Use.kt", &input)], 0, "val |fee", "sum", &[(0, "val |fee")]);
    }
    for prefix in ["@Test", "@GetMapping(\"/bill\")", "@Post(\"/bill\")"] {
        let input = format!("class Endpoints {{ {prefix} fun bill() = 7 }}");
        renamed(&[("Use.kt", &input)], 0, "fun |bill", "cost", &[(0, "fun |bill")]);
    }
    let text = "class Endpoint { fun bill(@RequestParam size: Int, @PathVariable(\"price\") fee: Int) = size + fee }";
    renamed(&[("Use.kt", text)], 0, "@RequestParam |size", "cost", &[]);
    renamed(&[("Use.kt", text)], 0, ") |fee", "cost", &[(0, ") |fee"), (0, "+ |fee")]);
}

#[test]
fn reflection_closes_property_renames_but_plain_library_calls_do_not() {
    let text="class Quote(val fee: Int)\nclass Other(val fee: Int)\nfun output(q: Quote) { println(q); java.util.Objects.requireNonNull(q); Quote::class.memberProperties }";
    renamed(&[("Use.kt", text)], 0, "Quote(val |fee", "cost", &[]);
    renamed(&[("Use.kt", text)], 0, "Other(val |fee", "cost", &[]);
    for call in
        ["gson.toJson(q)", "mapper.writeValueAsString(q)", "Quote::fee.name", "moshi.adapter(Quote::class.java)"]
    {
        let input = format!("class Quote(val fee: Int)\nfun use(q: Quote) = {call}");
        renamed(&[("Use.kt", &input)], 0, "val |fee", "cost", &[]);
    }
    let text =
        "class Quote(val fee: Int)\nfun use(q: Quote) { println(q); java.util.Objects.requireNonNull(q); listOf(q) }";
    renamed(&[("Use.kt", text)], 0, "val |fee", "cost", &[(0, "val |fee")]);
}

#[test]
fn rename_avoids_inherited_and_new_implicit_competitors() {
    let text = "open class Parent { fun cost() = 1 }\nclass Child : Parent() { fun fee() = 2 }";
    renamed(&[("Use.kt", text)], 0, "fun |fee", "cost", &[]);
    let text = "class Quote(val n: Int) { companion object Prices { fun fee() = 1 } }\nfun read() = Quote.fee() + Quote.Prices.fee()";
    renamed(&[("Use.kt", text)], 0, "fun |fee", "cost", &[(0, "fun |fee"), (0, "Quote.|fee"), (0, "Prices.|fee")]);
    let text = "class Quote(val amount: Int)\nfun use(q: Quote) = with(q) { amount }";
    renamed(&[("Use.kt", text)], 0, "val |amount", "cost", &[(0, "val |amount"), (0, "{ |amount")]);
    let text = "fun fee(n: Int) = n\nfun use() = fee(n = 1)";
    renamed(&[("Use.kt", text)], 0, "fee(|n:", "amount", &[(0, "fee(|n:"), (0, " = |n"), (0, "fee(|n =")]);
}

#[test]
fn rename_understands_ktor_and_java_name_readers_and_the_annotation_target() {
    for text in [
        "@Resource(\"/items\") class Items(val size: Int)",
        "class Items(@field:JsonProperty val size: Int)",
        "@Entity class Items(val size: Int)",
    ] {
        renamed(&[("Use.kt", text)], 0, "val |size", "length", &[]);
    }
    for text in [
        "@Resource(\"/items\") class Items(@SerialName(\"count\") val size: Int)",
        "@Entity class Items(@field:ColumnInfo(name=\"count\") val size: Int)",
    ] {
        renamed(&[("Use.kt", text)], 0, "val |size", "length", &[(0, "val |size")]);
    }
    let text = "class Row(val size: Int)\nfun read() = Row::class.java.getDeclaredField(\"size\")";
    renamed(&[("Use.kt", text)], 0, "val |size", "length", &[]);
    let text = "class Row(val size: Int)\nfun read() { val prop = Row::size; println(prop.name) }";
    renamed(&[("Use.kt", text)], 0, "val |size", "length", &[]);
}

#[test]
fn rename_source_sets_rejects_a_missing_or_unrelated_side() {
    let common = "package lib\nexpect class Price { fun fee(): Int }";
    let actual = "package lib\nactual class Price { actual fun fee() = 7 }";
    let files = [("src/commonMain/kotlin/Price.kt", common), ("src/jvmMain/kotlin/Price.kt", actual)];
    renamed(&files, 1, "fun |fee", "cost", &[(0, "fun |fee"), (1, "fun |fee")]);
    let files = [("src/commonMain/kotlin/Price.kt", common), ("src/jvmTest/kotlin/Price.kt", actual)];
    renamed(&files, 1, "fun |fee", "cost", &[]);
}

#[test]
fn common_kdoc_does_not_name_a_platform_property() {
    let files = [
        ("src/commonMain/kotlin/Measure.kt", "/** [Tools.size] and [UnitOfWork] */\n@file:JvmName(\"Tools\")\npackage p\nclass UnitOfWork\n@JvmName(\"size\") fun measure() = 1"),
        ("src/jvmMain/kotlin/Compat.kt", "package p\nobject Legacy { fun size() = 1 }\nval Tools = Legacy\n/** [Tools.size] */\nfun use() = Tools.size()"),
    ];
    renamed(&files, 1, "val |Tools", "Methods", &[(1, "val |Tools"), (1, "[|Tools.size]"), (1, "= |Tools.size()")]);
    renamed(&files, 0, "class |UnitOfWork", "Job", &[(0, "class |UnitOfWork"), (0, "[|UnitOfWork]")]);
}

#[test]
fn rename_keeps_template_spelling_and_every_kdoc_link() {
    let text = "/** [cost] and [price][cost] */\nfun cost() = 7\nfun output() = \"V: ${cost()}\"";
    renamed(
        &[("Use.kt", text)],
        0,
        "fun |cost",
        "fee",
        &[(0, "fun |cost"), (0, "[|cost] and"), (0, "[price][|cost]"), (0, "{|cost()")],
    );
    let text = "class Item(val cost: Int) { fun output() = \"$cost\" }";
    renamed(&[("Use.kt", text)], 0, "val |cost", "fee", &[(0, "val |cost"), (0, "$|cost")]);
}

#[test]
fn a_list_has_what_spells_the_name_and_doubts_what_nobody_follows() {
    // `this`, `super` and `copy` belong to a class as well, and none of them is its name.
    for (text, selected, is_complete) in [
        ("class A { fun f() = this }", "class |A", true),
        ("open class A { fun read() = 1 }\nclass B: A() { fun f() = super.read() }", "class |A", true),
        ("class A { companion object }\nval f = A.Companion", "class |A", true),
        ("data class A(val n: Int)\nfun f(a: A) = a.copy(n=1)", "class |A", true),
        ("class A : Foreign { override fun getPrice() = 1\n fun f() = price }", "fun |getPrice", false),
        ("class A { operator fun plus(n: Int) = n }\nfun f(a: A) = a + 1", "fun |plus", false),
        ("fun f(run: A.() -> Unit) = A().run()\nclass A", "f(|run", false),
        ("fun f(run: () -> Unit) = run()", "f(|run", true),
    ] {
        let files = [("Use.kt", text)];
        let g = Fixture::new(&files).now();
        let decl = declared_in(&g, "Use.kt", text, selected);
        let found = references(&g, decl, Purpose::Read, 1);
        assert_eq!(found.is_complete(), is_complete, "{text}");
    }
    let files = [("src/jvmMain/kotlin/Price.kt", "package lib\nactual fun cost() = 1")];
    let g = Fixture::new(&files).now();
    let decl = declared_in(&g, files[0].0, files[0].1, "fun |cost");
    assert!(!references(&g, decl, Purpose::Read, 1).is_complete());
}

#[test]
fn rename_callable_reference_variable_edits_its_call_not_the_method() {
    let text = "class Value { fun read() = 7 }\nfun use() { val read = Value()::read; print(read()) }";
    let files = [("Use.kt", text)];
    renamed(&files, 0, "val |read", "action", &[(0, "val |read"), (0, "print(|read")]);
    renamed(&files, 0, "fun |read", "send", &[(0, "fun |read"), (0, "::|read")]);
}

#[test]
fn this_in_an_actual_class_leaves_both_lists_complete() {
    let common = "package p\nexpect class Value { fun use(): Value }";
    let actual = "package p\nactual class Value { actual fun use() = this }";
    let files = [("src/commonMain/kotlin/Lib.kt", common), ("src/jvmMain/kotlin/Lib.kt", actual)];
    let g = Fixture::new(&files).now();
    for (path, text) in files {
        let decl = declared_in(&g, path, text, "class |Value");
        assert!(references(&g, decl, Purpose::Read, 1).is_complete(), "{path}");
    }
}

#[test]
fn inherited_operator_names_still_count_implicit_uses() {
    let text = "interface Bill { operator fun plus(n: Int): Int }\nclass Charge : Bill { override fun plus(n: Int) = n }\nfun call(b: Bill) = b + 7";
    renamed(&[("Use.kt", text)], 0, "override fun |plus", "add", &[]);
}

#[test]
fn everyday_components_use_their_position_and_the_declared_element_type() {
    let lib = "package model\nclass Key { fun hit() = 0 }\nclass T { fun hit() = 1 }\ndata class Row<V>(val key: Key, val value: V)";
    let source = "import model.*
fun use(data: Row<T>, pairs: Pair<T, Key>, map: Map<Key, T>, entry: Map.Entry<Key, T>) {
    val (_, row) = data
    val (first, _) = pairs
    val (_, value) = entry
    row.hit()
    first.hit()
    value.hit()
    for ((k, a) in map) { k.hit(); a.hit() }
}";
    let hit = "Lib.kt#fun |hit() = 1";
    check(
        &[("Lib.kt", lib)],
        source,
        &[
            ("row.|hit", hit), ("first.|hit", hit), ("value.|hit", hit),
            ("k.|hit", "Lib.kt#fun |hit() = 0"), ("a.|hit", hit),
        ],
    );
}

#[test]
fn everyday_lambdas_use_written_inputs_and_only_the_immediate_list_contents() {
    let source = "class T { fun hit() = 1 }
class U { fun hit() = 2 }
val read: (T) -> Int = { a -> a.hit() }
val mixed: (U, T) -> Int = { s, t -> s.hit() + t.hit() }
val implicit: (T) -> Int = { it.hit() }
fun use(flag: Boolean) {
    listOf(T(), T()).forEach { x -> x.hit() }
    listOf(T(), U()).forEach { y -> y.hit() }
    val stored = mutableListOf(T())
    stored.forEach { z -> z.hit() }
    val one = if (flag) T() else T()
    val two = when (flag) { true -> U(); else -> U() }
    val three = if (flag) T() else U()
    one.hit(); two.hit(); three.hit()
}";
    let hit = "fun |hit() = 1";
    check(
        &[],
        source,
        &[
            ("a.|hit", hit), ("s.|hit", "fun |hit() = 2"), ("t.|hit", hit), ("it.|hit", hit),
            ("x.|hit", hit), ("y.|hit", ""), ("z.|hit", ""),
            ("one.|hit", hit), ("two.|hit", "fun |hit() = 2"), ("three.|hit", ""),
        ],
    );
}

#[test]
fn everyday_value_edits_recheck_unchanged_callers_in_memory_and_from_disk() {
    let client = "fun use(r: Row) { val (a, _) = r; a.hit(); one.hit(); publicView.hit() }";
    let original = "class T { fun hit() = 1 }\nclass U { fun hit() = 2 }\ndata class Row(val a: T, val k: Int)\nval one by lazy { T() }\nval publicView = object : V { override fun hit() = 0 }\ninterface V { fun hit(): Int }";
    let changed = original.replace("a: T", "a: U").replace("{ T() }", "{ U() }").replace(" V ", " W ");
    let mut f = Fixture::new(&[("Use.kt", client), ("Types.kt", original)]);
    let compare = |f: &Fixture| {
        let expected = everything(&f.fresh());
        let g = f.now();
        assert_eq!(everything(&g), expected);
        let (restored, stale) = reopen(f, &kept(&g));
        assert!(stale.is_empty());
        assert_eq!(everything(&restored), expected);
    };
    for (source, line) in [(original, 1), (&changed[..], 2)] {
        f.edit("Types.kt", Some(source));
        compare(&f);
        for site in ["a.|hit", "one.|hit"] {
            assert!(ask(&f.now(), "Use.kt", client, site)[0].starts_with(&format!("Types.kt:{line}:")), "{site}");
        }
    }
    f.rename("Types.kt", "Rates.kt");
    compare(&f);
    f.rename("Rates.kt", "Types.kt");
    compare(&f);
    f.edit("Types.kt", None);
    compare(&f);
    f.edit("Types.kt", Some(original));
    compare(&f);
}

#[test]
fn everyday_enum_values_have_the_enum_type_not_the_entry_body() {
    let lib = "package model
enum class Status(val label: Int) {
    PAID(1) { override fun cost() = 2 }, OPEN(3);
    open fun cost() = label
}";
    let source = "package app
import model.Status
import model.Status.OPEN
fun Status.show() = label
fun read() {
    val s = Status.PAID
    s.label
    Status.PAID.cost()
    model.Status.OPEN.show()
    OPEN.label
    Status.entries.map { it.cost() }
    Status.values().first().label
    Status.valueOf(\"PAID\").cost()
    Status.entries[0].show()
    for (state in Status.entries) state.cost()
    for (entry in Status.values()) entry.label
}";
    check(
        &[("Status.kt", lib)],
        source,
        &[
            ("s.|label", "Status.kt#val |label"),
            ("PAID.|cost", "Status.kt#open fun |cost"),
            ("OPEN.|show", "Status.|show"),
            ("OPEN.|label", "Status.kt#val |label"),
            ("it.|cost", "Status.kt#open fun |cost"),
            ("first().|label", "Status.kt#val |label"),
            ("PAID\").|cost", "Status.kt#open fun |cost"),
            ("[0].|show", "Status.|show"),
            ("state.|cost", "Status.kt#open fun |cost"),
            ("entry.|label", "Status.kt#val |label"),
        ],
    );
}

#[test]
fn everyday_synthetic_results_do_not_replace_a_declared_value_or_factory() {
    let source = "enum class Code { entries; fun key() = 1 }
class Item { fun key() = 2 }
fun listOf(x: Item): List<Code> = kotlin.collections.listOf(Code.entries)
fun show() {
    Code.entries.key()
    listOf(Item()).forEach { it.key() }
}";
    check(&[], source, &[
        ("Code.|entries.key", "Code { |entries"),
        ("entries.|key", "fun |key() = 1"),
        ("it.|key", "fun |key() = 1"),
    ]);
}
#[test]
fn everyday_object_values_hide_implementation_members_at_the_public_boundary() {
    let lib = "package model
interface View { fun show(): Int }
val exposed = object : View { override fun show() = 1; val size = 1 }
fun factory() = object : View { override fun show() = 2 }
object Registry { val view = Widget() }
class Widget { companion object { val one = Widget() }
 fun paint() = 1 }";
    let source = "package app
import model.*
private val hidden = object : View { override fun show() = 3; val size = 2 }
class Window {
    private val field = object : View { override fun show() = 4 }
    fun read() {
        val a = object : View { override fun show() = 5; val data = 6 }
        a.data
        a.show()
        field.show()
        hidden.size
        exposed.show()
        factory().show()
        exposed.size
        Registry.view.paint()
        Widget.one.paint()
    }
}";
    check(
        &[("Model.kt", lib)],
        source,
        &[
            ("a.|data", "val |data"),
            ("a.|show", "fun |show() = 5"),
            ("field.|show", "fun |show() = 4"),
            ("hidden.|size", "val |size"),
            ("exposed.|show", "Model.kt#fun |show():"),
            ("factory().|show", "Model.kt#fun |show():"),
            ("exposed.|size", ""),
            ("view.|paint", "Model.kt#fun |paint"),
            ("one.|paint", "Model.kt#fun |paint"),
        ],
    );
}

#[test]
fn everyday_lazy_values_use_the_platform_result_not_an_arbitrary_delegate() {
    let text = "class Box { fun hit() = 1 }
class C { val b by lazy { Box() }
    fun read() = b.hit() }
fun check() { val local by lazy { Box() }; local.hit() }";
    check(&[], text, &[("b.|hit", "fun |hit"), ("local.|hit", "fun |hit")]);
    for prefix in ["fun lazy(block: () -> Box) = Other()", "import vendor.lazy"] {
        let text = format!("{prefix}\nclass Other\nclass Box {{ fun hit() = 1 }}\nval b by lazy {{ Box() }}\nfun f() = b.hit()");
        check(&[], &text, &[("b.|hit", "")]);
    }
}

#[test]
fn generated_enum_accessors_are_not_writable_enum_names() {
    let text = "enum class Mode { START, STOP }\nfun all() = Mode.values()\nfun named() = Mode.valueOf(\"START\")";
    let g = Fixture::new(&[("Use.kt", text)]).now();
    let decl = declared_in(&g, "Use.kt", text, "class |Mode");
    assert!(references(&g, decl, Purpose::Read, 1).is_complete());
    let edits = [(0, "class |Mode"), (0, "= |Mode.values"), (0, "= |Mode.valueOf")];
    renamed(&[("Use.kt", text)], 0, "class |Mode", "Choice", &edits);
}

#[test]
fn explicit_type_arguments_exclude_a_nongeneric_namesake() {
    let text = "object Factory {\n fun arrayOf(n: Int) = n\n fun <T> keep(t: T) = t\n fun run(n: Int) {\n  val a = arrayOf<Int>(n)\n  val b = arrayOf(n)\n  val c = keep<Int>(n)\n }\n}";
    let sites = [("a = |arrayOf", ""), ("b = |arrayOf", "fun |arrayOf"), ("c = |keep", "> |keep")];
    check(&[], text, &sites);
    check(&[("Peer.java", "class Peer { int copy(int n) { return Factory.INSTANCE.arrayOf(n); } }")], text, &sites);
}

#[test]
fn reading_an_enum_name_from_input_puts_only_that_enum_at_risk() {
    let java = ("api/Suit.java", "package api; public enum Suit { HEARTS, SPADES }");
    let kotlin = ("api/Suit.kt", "package api\nenum class Suit { HEARTS, SPADES }");
    for (suit, path, code) in [
        (java, "Use.java", "import api.Suit; class Use { Object read(String s) { return Suit.valueOf(s); } }"),
        (
            java,
            "Use.java",
            "import api.Suit; class Use { Object read(String s) { return Enum.valueOf(Suit.class, s); } }",
        ),
        (
            java,
            "Use.java",
            "import static api.Suit.valueOf; class Use { Object read(String s) { return valueOf(s); } }",
        ),
        (java, "Use.java", "import static api.Suit.*; class Use { Object read(String s) { return valueOf(s); } }"),
        (
            java,
            "Use.java",
            "import api.Suit; class Use { java.util.function.Function<String, Suit> read = Suit::valueOf; }",
        ),
        (kotlin, "Use.kt", "import api.Suit\nfun read(s: String) = Suit.valueOf(s)"),
        (kotlin, "Use.kt", "import api.Suit\nfun read(s: String) = enumValueOf<Suit>(s)"),
        (kotlin, "Use.kt", "fun read(s: String) = kotlin.enumValueOf<api.Suit>(s)"),
        (kotlin, "Use.kt", "import api.Suit\nimport kotlin.enumValueOf as parse\nfun read(s: String) = parse<Suit>(s)"),
        (kotlin, "Use.kt", "import api.Suit\nfun read(s: String) = Suit.valueOf(\"${s}\")"),
        (kotlin, "Use.kt", "import api.Suit.valueOf as parse\nfun read(s: String) = parse(s)"),
        (kotlin, "Use.kt", "import api.Suit\nval read: (String) -> Suit = Suit::valueOf"),
    ] {
        let other = ("Other.java", "enum Other { NORTH, SOUTH }");
        let files = [suit, (path, code), other];
        renamed(&files, 0, "{ |HEARTS", "RED", &[]);
        renamed(&files, 0, ", |SPADES", "BLACK", &[]);
        renamed(&files, 2, "{ |NORTH", "UP", &[(2, "{ |NORTH")]);
    }
    for (suit, use_file) in [
        (java, ("Use.java", "import api.Suit; class Use { String name = Suit.valueOf(\"HEARTS\").name(); }")),
        (kotlin, ("Use.kt", "import api.Suit\nval name = enumValueOf<Suit>(\"HEARTS\").toString()")),
        (kotlin, ("Use.kt", "import api.Suit\nval named = enumValueOf<Suit>(\"HEARTS\")")),
    ] {
        let files = [suit, use_file];
        renamed(&files, 0, "{ |HEARTS", "RED", &[]);
        renamed(&files, 0, ", |SPADES", "BLACK", &[(0, ", |SPADES")]);
    }
}

#[test]
fn an_implicit_receiver_can_reach_an_outer_class_across_an_anonymous_object() {
    let text = "class Channel { fun input() = object { fun close() = this@Channel.done() }\n fun done() {} }";
    let files = [("Use.kt", text)];
    let g = Fixture::new(&files).now();
    let decl = declared_in(&g, "Use.kt", text, "class |Channel");
    assert!(references(&g, decl, Purpose::Read, 1).is_complete());
    renamed(&files, 0, "class |Channel", "Pipe", &[(0, "class |Channel"), (0, "this@|Channel")]);
    renamed(&files, 0, "fun |done", "finish", &[(0, "fun |done"), (0, "Channel.|done")]);
}

#[test]
fn mixed_java_properties_records_and_sam_parameters_are_not_local_decoys() {
    let source = "package api; public class Bill { public int getFee(){return 1;} public void setFee(int n){} public record Row(int cost){} public interface Entry { int map(Row row); } public static int apply(Entry e){return 0;} private int secret; }";
    let use_ = "package api\nfun read(b: Bill) { b.fee = 7; println(b.fee); println(b.secret); Bill.apply { row -> row.cost } }";
    let files = [("Bill.java", source), ("Use.kt", use_)];
    check(
        &files[..1],
        use_,
        &[
            // K2 binds even a synthetic property write to its getter.
            ("b.|fee =", "Bill.java#int |getFee"),
            ("println(b.|fee)", "Bill.java#int |getFee"),
            ("b.|secret", ""),
            ("Bill.|apply", "Bill.java#int |apply"),
            ("row.|cost", "Bill.java#int |cost"),
        ],
    );
    renamed(&files, 0, "int |getFee", "amount", &[]);
    renamed(&files, 0, "int |cost", "price", &[(0, "int |cost"), (1, "row.|cost")]);
}

#[test]
fn mixed_java_can_use_static_imports_accessors_and_the_class_of_a_file() {
    let lib="@file:JvmName(\"Bills\")\npackage api\nclass Bill(var fee: Int) { companion object { @JvmStatic fun rate() = 1; fun offer() = 2 } }\n@JvmName(\"quoted\") fun quote() = 2\nfun total() = 3";
    let user="package app; import static api.Bills.total; import api.Bills; import api.Bill; class Use { int f(Bill b){b.setFee(2); return b.getFee()+Bill.rate()+Bill.Companion.offer()+Bills.quoted()+total();} }";
    let files = [("Lib.kt", lib), ("Use.java", user)];
    let g = Fixture::new(&files).now();
    for (site, decl) in [
        ("b.|setFee", "var |fee"),
        ("b.|getFee", "var |fee"),
        ("Bill.|rate", "fun |rate"),
        ("Companion.|offer", "fun |offer"),
        ("Bills.|quoted", "fun |quote"),
        ("+|total()", "fun |total"),
    ] {
        assert_eq!(ask(&g, "Use.java", user, site)[0], ask(&g, "Lib.kt", lib, decl)[0], "{site}");
    }
    renamed(&files, 0, "var |fee", "cost", &[]);
    renamed(&files, 0, "fun |quote", "request", &[(0, "fun |quote")]);
    renamed(&files, 0, "fun |rate", "charge", &[(0, "fun |rate"), (1, "Bill.|rate")]);
}

#[test]
fn mixed_jvm_names_and_java_getters_invalidate_uses_after_reopen() {
    let lib="package api\nobject App { @JvmField val origin = 3; @JvmOverloads fun cost(n:Int=2)=n }\nfun amount()=Item().fee";
    let java =
        "package api; public class Item { public int getFee(){return App.origin+App.INSTANCE.cost()+LibKt.amount();} }";
    let files = [("Lib.kt", lib), ("Item.java", java)];
    let mut p = Fixture::new(&files);
    for (site, decl) in
        [("App.|origin", "val |origin"), ("INSTANCE.|cost", "fun |cost"), ("LibKt.|amount", "fun |amount")]
    {
        assert_eq!(ask(&p.now(), "Item.java", java, site)[0], ask(&p.now(), "Lib.kt", lib, decl)[0], "{site}");
    }
    let g = p.edit("Lib.kt", Some(&lib.replace("fun amount", "@JvmName(\"sum\") fun amount")));
    assert!(ask(&g, "Item.java", java, "LibKt.|amount")[0].starts_with("Unresolved"));
    assert_eq!(everything(&g), everything(&p.fresh()));
    let (restored, stale) = reopen(&p, &kept(&g));
    assert!(stale.is_empty());
    assert_eq!(everything(&g), everything(&restored));
    let g = p.edit("Item.java", Some(&java.replace("getFee", "getCharge")));
    assert!(ask(&g, "Lib.kt", &lib.replace("fun amount", "@JvmName(\"sum\") fun amount"), "().|fee")[0]
        .starts_with("Unresolved"));
    assert_eq!(everything(&g), everything(&p.fresh()));
}

#[test]
fn mixed_written_types_keep_their_own_imports_and_java_boxing_rules() {
    let lib="package api\nimport java.lang.reflect.Type\nclass Reply { fun code() = 7 }\nclass Api { fun parse(s: String?): Reply = Reply()\n fun parse(n: Int): Reply = Reply()\n fun parse(n: Int?): Reply = Reply()\n fun parse(c: Class<*>): Reply = Reply()\n fun parse(t: Type): Reply = Reply()\n enum class Status { PAID, OPEN } }";
    let user="package api; class Use { int f(Api a, Integer n) { Api.Status s = Api.Status.PAID; return a.parse(n).code()+a.parse(1).code()+a.parse(\"paid\").code()+a.parse(String.class).code(); } }";
    let g = Fixture::new(&[("Api.kt", lib), ("Use.java", user)]).now();
    for (use_, decl) in [
        ("Status.|PAID", "|PAID"),
        ("a.|parse(n)", "|parse(n: Int?)"),
        ("a.|parse(1)", "|parse(n: Int)"),
        ("a.|parse(\"", "|parse(s:"),
        ("parse(n).|code", "|code()"),
    ] {
        assert_eq!(ask(&g, "Use.java", user, use_)[0], ask(&g, "Api.kt", lib, decl)[0], "{use_}");
    }
    // Without the classpath we do not rank Class<*> above java.lang.reflect.Type.
    assert!(ask(&g, "Use.java", user, "a.|parse(String")[0].starts_with("Ambiguous("));
}

#[test]
fn mixed_synthetic_writes_and_mangled_calls_reject_spelling_changes() {
    let java = "package api; class Bill { public int getFee(){return 7;} public void setFee(int v){} int pay(Rate r){return r.cost$module();} }";
    let kt = "package api\nclass Rate { internal fun cost() = 7 }\nfun collect(b: Bill) { b.fee = 2 }";
    let files = [("Bill.java", java), ("Rate.kt", kt)];
    renamed(&files, 0, "void |setFee", "adjust", &[]);
    renamed(&files, 1, "fun |cost", "charge", &[]);
    let g = Fixture::new(&files).now();
    assert_eq!(ask(&g, "Bill.java", java, "r.|cost$")[0], ask(&g, "Rate.kt", kt, "fun |cost")[0]);
}

#[test]
fn mixed_property_reader_tracks_renames_deletions_and_restores() {
    let java = "package api; class Use { int read(Price p){ return p.getFee(); } }";
    let kt = "package api\nclass Price(val fee: Int)";
    let renamed = kt.replace("fee", "cost");
    let mut p = Fixture::new(&[("Use.java", java), ("Price.kt", kt)]);
    let mut target = ask(&p.now(), "Price.kt", kt, "val |fee");
    // The parameter and the property share one token.
    target.dedup();
    assert_eq!(ask(&p.now(), "Use.java", java, "p.|getFee"), target);
    for edit in [Some(renamed.as_str()), None, Some(kt)] {
        let g = p.edit("Price.kt", edit);
        let result = ask(&g, "Use.java", java, "p.|getFee");
        if edit == Some(kt) {
            assert_eq!(result, target);
        } else {
            assert!(result[0].starts_with("Unresolved"), "{result:?}");
        }
        let expected = everything(&p.fresh());
        assert_eq!(everything(&g), expected);
        let (restored, stale) = reopen(&p, &kept(&g));
        assert!(stale.is_empty());
        assert_eq!(everything(&restored), expected);
    }
}

#[test]
fn mixed_nested_constructor_and_boolean_property_do_not_lose_their_callers() {
    let java = "package api; class Quote { static class Price { public boolean isPaid() { return true; } } }";
    let kt = "package api\nfun read() = Quote.Price().isPaid";
    let files = [("Quote.java", java), ("Read.kt", kt)];
    check(
        &files[..1],
        kt,
        &[("Quote.|Price", "Quote.java#class |Price"), ("().|isPaid", "Quote.java#boolean |isPaid")],
    );
    renamed(&files, 0, "boolean |isPaid", "done", &[]);
    renamed(&files, 0, "class |Price", "Rate", &[(0, "class |Price"), (1, "Quote.|Price")]);
}

#[test]
fn mixed_java_contract_and_kotlin_override_share_a_signature_not_a_target() {
    let api = "package demo; public interface Api { int price(int count); }";
    let store = "package demo\nclass Store : Api { override fun price(count: Int) = count }";
    let use_ = "package demo\nfun charge(store: Store, api: Api, n: Int) = store.price(n) + api.price(n)";
    let files = [("Api.java", api), ("Store.kt", store), ("Use.kt", use_)];
    check(&files[..2], use_, &[("store.|price", "Store.kt#fun |price"), ("api.|price", "Api.java#int |price")]);
    let sites = [(0, "int |price"), (1, "fun |price"), (2, "store.|price"), (2, "api.|price")];
    renamed(&files, 0, "int |price", "cost", &sites);
    renamed(&files, 1, "fun |price", "cost", &sites);
}

#[test]
fn mixed_kotlin_contract_and_java_override_change_together() {
    let api = "package demo\ninterface Api { fun price(count: Int): Int }";
    let store = "package demo; class Store implements Api { public int price(int count) { return count; } }";
    let use_ = "package demo\nfun charge(store: Store, api: Api, n: Int) = store.price(n) + api.price(n)";
    let files = [("Api.kt", api), ("Store.java", store), ("Use.kt", use_)];
    check(&files[..2], use_, &[("store.|price", "Store.java#int |price"), ("api.|price", "Api.kt#fun |price")]);
    let sites = [(0, "fun |price"), (1, "int |price"), (2, "store.|price"), (2, "api.|price")];
    renamed(&files, 0, "fun |price", "cost", &sites);
    renamed(&files, 1, "int |price", "cost", &sites);
}

#[test]
fn unknown_receivers_leave_doubts_under_the_callers_spelling() {
    let java =
        "package demo; class Gift { public int getPrice() { return 7; } int read(Unknown x) { return x.getFee(); } }";
    let kt = "package demo\nclass Bill(val fee: Int)\nfun read(x: Unknown) = x.price";
    let g = Fixture::new(&[("Gift.java", java), ("Bill.kt", kt)]).now();
    for (file, source, quote) in [("Gift.java", java, "int |getPrice"), ("Bill.kt", kt, "val |fee")] {
        let target = declared_in(&g, file, source, quote);
        assert!(!references(&g, target, Purpose::Read, 1).is_complete(), "{quote}");
    }
}

#[test]
fn loop_names_end_with_the_body_even_when_destructured() {
    let src="fun sum(xs: List<Int>, pairs: List<Pair<Int,Int>>, item: Int) { for (item in xs) { print(item) }\n for ((k, v) in pairs) { print(k + v) }\n print(item) }";
    let files = [("Use.kt", src)];
    renamed(&files, 0, "for (|item", "entry", &[(0, "for (|item"), (0, "{ print(|item")]);
    renamed(&files, 0, "((|k,", "key", &[(0, "((|k,"), (0, "print(|k +")]);
    renamed(&files, 0, "((|k,", "v", &[]);
}

#[test]
fn direct_and_qualified_super_select_the_declaring_parent() {
    let src = "open class A { open fun cost()=1 }
class Child:A(){ override fun cost() = super.cost()+1 }
interface B { fun cost()=2 }
class Both:A(),B{ override fun cost()=super<A>.cost()+super<B>.cost() }";
    check(
        &[],
        src,
        &[
            ("super.|cost", "Use.kt#open fun |cost"),
            ("super<A>.|cost", "Use.kt#open fun |cost"),
            ("super<B>.|cost", "Use.kt#B { fun |cost"),
        ],
    );
}

#[test]
fn single_star_call_does_not_hide_an_explicit_ambiguity() {
    let code = "package client\nimport lib.*\nimport rival.*\nfun run() = makeA()";
    let library = ("Lib.kt", "package lib\nfun makeA() = 1");
    check(&[library, ("Rival.kt", "package rival\nfun makeA() = 2")], code, &[("= |makeA", "")]);
    check(&[library, ("Rival.kt", "package rival\nfun makeB() = 2")], code, &[("= |makeA", "Lib.kt#fun |makeA")]);
}

#[test]
fn lateinit_exposes_the_field_without_hiding_its_accessors() {
    let kotlin = "package api\nclass Holder { lateinit var token: String\nvar ordinary = 3 }";
    let java="package api; class Main { String f(Holder h) { h.token = h.getToken(); h.setToken(h.token); return h.ordinary; } }";
    let files = [("Holder.kt", kotlin), ("Main.java", java)];
    let g = Fixture::new(&files).now();
    for at in ["h.|token =", "h.|getToken", "h.|setToken", "(h.|token"] {
        assert_eq!(ask(&g, "Main.java", java, at)[0], ask(&g, "Holder.kt", kotlin, "var |token")[0], "{at}");
    }
    assert!(ask(&g, "Main.java", java, "h.|ordinary")[0].starts_with("Unresolved"));
    renamed(&files, 0, "var |token", "code", &[]);
}

#[test]
fn an_explicit_import_inside_an_external_callback_ignores_unrelated_methods() {
    let lib = ("Lib.kt", "package ui\nfun Screen(dark: Boolean)=1");
    let text = "package app\nimport ui.Screen\nimport outside.setContent\nfun run(){ setContent { Screen(true) } }";
    let files = [lib, ("Use.kt", text)];
    check(&[lib], text, &[("{ |Screen", "Lib.kt#fun |Screen")]);
    renamed(&files, 0, "fun |Screen", "Page", &[(0, "fun |Screen"), (1, "ui.|Screen"), (1, "{ |Screen")]);
    let mut f = Fixture::new(&files);
    for source in [Some("class Receiver { fun Screen(dark:Boolean)=1 }"), None] {
        let g = f.edit("Receiver.kt", source);
        assert_eq!(ask(&g, "Use.kt", text, "{ |Screen"), ask(&g, "Lib.kt", lib.1, "fun |Screen"));
        assert_eq!(everything(&g), everything(&f.fresh()));
    }
}

#[test]
fn imported_factory_and_object_share_a_name_not_a_use() {
    for (kind, source) in [
        ("object", "object Theme { val fee = 7 }"),
        ("interface", "interface Theme { companion object { val fee = 7 } }"),
    ] {
        let lib = format!("package ui\nfun Theme(dark:Boolean)=7\n{source}");
        let text = "package app\nimport ui.Theme\nfun run() = Theme(true) + Theme.fee";
        let files = [("Lib.kt", lib.as_str()), ("Use.kt", text)];
        let g = Fixture::new(&files).now();
        assert_eq!(ask(&g, "Use.kt", text, "= |Theme"), ask(&g, "Lib.kt", &lib, "fun |Theme"));
        assert_eq!(ask(&g, "Use.kt", text, "+ |Theme"), ask(&g, "Lib.kt", &lib, &format!("{kind} |Theme")));
        assert_eq!(ask(&g, "Use.kt", text, "Theme.|fee"), ask(&g, "Lib.kt", &lib, "val |fee"));
        renamed(&files, 0, "fun |Theme", "Page", &[]);
        renamed(&files, 0, &format!("{kind} |Theme"), "Page", &[]);
    }
}

#[test]
fn imported_extension_keeps_its_binding_in_the_renamed_view() {
    let lib = ("Lib.kt", "package ui\nfun String.shout()=length");
    let text = "package app\nimport ui.shout\nfun use()=\"abc\".shout()";
    renamed(
        &[lib, ("Use.kt", text)],
        0,
        "String.|shout",
        "yell",
        &[(0, "String.|shout"), (1, "ui.|shout"), (1, "\"abc\".|shout")],
    );
    let alias = "package app\nimport ui.shout as say\nfun use()=\"abc\".say()";
    renamed(&[lib, ("Use.kt", alias)], 0, "String.|shout", "yell", &[(0, "String.|shout"), (1, "ui.|shout")]);
}

#[test]
fn pinned_method_and_property_names_leave_foreign_calls_in_place() {
    let kt =
        "package api\nclass Custom { @JvmName(\"run\") fun execute()=7\n@get:JvmName(\"version\") val tag=execute() }";
    let java = "package api; class J { int read(Custom c){ return c.run()+c.version(); } }";
    let files = [("Custom.kt", kt), ("J.java", java)];
    renamed(&files, 0, "fun |execute", "process", &[(0, "fun |execute"), (0, "tag=|execute")]);
    renamed(&files, 0, "val |tag", "label", &[(0, "val |tag")]);
}

#[test]
fn safe_navigation_and_calls_keep_nullable_results_until_proven_otherwise() {
    let lib=("Leaf.kt","class Leaf(val n:Int)\nclass Holder(val leaf:Leaf){ fun read()=leaf }\nfun Leaf.cost()=0\n@JvmName(\"nullableCost\") fun Leaf?.cost()=1\nfun price(x:Leaf)=0\n@JvmName(\"nullablePrice\") fun price(x:Leaf?)=1");
    let text="fun use(h:Holder?) { val m=h?.leaf; m.cost(); price(m); price(h?.read()); if(m!=null) { m.cost(); price(m) } }";
    check(
        &[lib],
        text,
        &[
            ("; m.|cost", "Leaf.kt#Leaf?.|cost"),
            ("; |price(m)", "Leaf.kt#) fun |price"),
            ("; |price(h", "Leaf.kt#) fun |price"),
            ("{ m.|cost", "Leaf.kt#Leaf.|cost"),
            ("m.cost(); |price(m) }", "Leaf.kt#\nfun |price"),
        ],
    );
}

#[test]
fn implicit_receiver_and_return_labels_follow_the_callee_not_a_written_label() {
    let text="class Box(val tag:Int)\nfun build(box:Box, f:Box.()->Int)=box.f()\nfun run(b:Box)=build(b) { return@build this@build.tag }";
    let files = [("Use.kt", text)];
    renamed(
        &files,
        0,
        "fun |build",
        "wrap",
        &[(0, "fun |build"), (0, "=|build"), (0, "return@|build"), (0, "this@|build")],
    );
    let shadow = "fun each(block:()->Int)=block()\nfun use()=each each@{return@each 7}";
    renamed(&[("Use.kt", shadow)], 0, "fun |each", "visit", &[(0, "fun |each"), (0, "=|each")]);
}

#[test]
fn a_private_rename_cannot_hide_a_visible_super_member() {
    let text="open class Base { open fun greet()=1\nprivate fun local()=0\nopen val value=1 }\nclass Sub:Base() {private fun helper()=2\nprivate val fee=3\nfun use()=helper()+fee}";
    let files = [("Use.kt", text)];
    renamed(&files, 0, "fun |helper", "greet", &[]);
    renamed(&files, 0, "val |fee", "value", &[]);
    renamed(&files, 0, "fun |helper", "local", &[(0, "fun |helper"), (0, "=|helper")]);
}

#[test]
fn a_boolean_property_write_protects_the_java_setter() {
    let java = "package api; class Flag { public boolean isActive(){return true;} public void setActive(boolean b){} }";
    let kt = "package api\nfun use(f: Flag) { f.isActive = true }";
    let files = [("Flag.java", java), ("Use.kt", kt)];
    renamed(&files, 0, "void |setActive", "setEnabled", &[]);
    renamed(
        &[files[0], ("Use.kt", "package api\nfun use(f: Flag)=f.isActive")],
        0,
        "void |setActive",
        "setEnabled",
        &[(0, "void |setActive")],
    );
}

#[test]
fn a_kotlin_property_implemented_by_a_java_bean_cannot_be_detached() {
    let kt = "package api\ninterface Rate { val fee:Int }\nfun cost(r:Rate)=r.fee";
    let java = "package api; class Quote implements Rate { public int getFee(){return 7;} }";
    let files = [("Rate.kt", kt), ("Quote.java", java)];
    renamed(&files, 0, "val |fee", "amount", &[]);
    renamed(&files, 1, "int |getFee", "getAmount", &[]);
}

#[test]
fn named_jvm_names_cover_file_declaration_getter_and_setter() {
    let kt="@file:JvmName(name=\"Bridge\")\npackage api\nfun fee()=7\nclass Custom { @JvmName(name=\"runRenamed\") fun execute()=fee()\nvar special=7\n@JvmName(\"readSpecial\") get()=field\n@JvmName(name=\"writeSpecial\") set(value) {field=value} }";
    let java="package api; class Main { int run(Custom c){ c.writeSpecial(7); return c.runRenamed()+c.readSpecial()+Bridge.fee(); } }";
    let files = [("Custom.kt", kt), ("Main.java", java)];
    let g = Fixture::new(&files).now();
    for (site, decl) in [
        ("c.|runRenamed", "fun |execute"),
        ("c.|readSpecial", "var |special"),
        ("c.|writeSpecial", "var |special"),
        ("Bridge.|fee", "fun |fee"),
    ] {
        assert_eq!(ask(&g, "Main.java", java, site), ask(&g, "Custom.kt", kt, decl), "{site}");
    }
    renamed(&files, 0, "var |special", "total", &[(0, "var |special")]);
}

#[test]
fn contract_renames_visit_each_level_once_even_across_languages() {
    use crate::engine::work::counted;
    fn cost(depth: usize, mixed: bool) -> usize {
        let mut classes =
            vec![("C0.kt".to_owned(), "package demo\nopen class C0 { open fun step(): Int = 0 }".to_owned())];
        for i in 1..depth {
            let prev = i - 1;
            let item = if mixed && i % 2 == 1 {
                (format!("C{i}.java"),format!("package demo; public class C{i} extends C{prev} {{ @Override public int step() {{ return {i}; }} }}"))
            } else {
                (
                    format!("C{i}.kt"),
                    format!("package demo\nopen class C{i} : C{prev}() {{ override fun step(): Int = {i} }}"),
                )
            };
            classes.push(item);
        }
        let files = classes.iter().map(|(file, body)| (file.as_str(), body.as_str())).collect::<Vec<_>>();
        let g = Fixture::new(&files).now();
        let target = declared_in(&g, files[0].0, files[0].1, "fun |step");
        let (found, counts) = counted(|| rename_references(&g, target, "advance", 1));
        assert!(found.is_complete() && found.obstacles.is_empty(), "{mixed} {depth}: {:?}", listed_as(&g, &found));
        assert_eq!(found.twins.len() + 1, depth);
        counts.values().sum()
    }
    for mixed in [false, true] {
        let (a, b) = (cost(20, mixed), cost(40, mixed));
        eprintln!("mixed={mixed} 20: {a}, 40: {b}");
        assert!(b * 10 <= a * 21, "mixed={mixed}: {a} -> {b}");
    }
}

#[test]
fn inherited_nested_annotation_can_replace_a_package_name_and_disappear_again() {
    let outer = "package demo; @interface Tag {}";
    let owner = "package demo; class Base {}";
    let nested = "package demo; class Base { public @interface Tag {} }";
    let usage = "package demo; class Use extends Base { @Tag void run(){} }";
    let mut f = Fixture::new(&[("Tag.java", outer), ("Base.java", owner), ("Use.java", usage)]);
    let check = |g: &crate::engine::generation::Generation, path: &str| {
        assert!(ask(g, "Use.java", usage, "@|Tag")[0].starts_with(path))
    };
    check(&f.now(), "Tag.java");
    for (edited, path) in [(nested, "Base.java"), (owner, "Tag.java")] {
        let g = f.edit("Base.java", Some(edited));
        check(&g, path);
        let fresh = everything(&f.fresh());
        assert_eq!(everything(&g), fresh);
        let (restored, stale) = reopen(&f, &kept(&g));
        assert!(stale.is_empty());
        assert_eq!(everything(&restored), fresh);
    }
}

#[test]
fn an_unresolved_callable_can_still_name_the_loop_binding_or_package_function() {
    let text = "fun item()=1\nfun run(items: Outside) { for (item in items) { print(item()) } }";
    let g = Fixture::new(&[("Use.kt", text)]).now();
    for target in ["for (|item", "fun |item"] {
        let decl = declared_in(&g, "Use.kt", text, target);
        assert!(!references(&g, decl, Purpose::Read, 1).is_complete(), "{target}");
        renamed(&[("Use.kt", text)], 0, target, "other", &[]);
    }
}

#[test]
fn a_name_reader_in_another_file_prevents_a_property_rename_but_not_a_local_rename() {
    let kt = "class Quote(val fee: Int) { fun read(extra: Int) = fee + extra }";
    let java = "class Use { Object load(Object obj){ return new Gson().toJson(obj); } }";
    let files = [("Quote.kt", kt), ("Use.java", java)];
    renamed(&files, 0, "val |fee", "cost", &[]);
    renamed(&files, 0, "read(|extra", "add", &[(0, "read(|extra"), (0, "+ |extra")]);
    renamed(&files[..1], 0, "val |fee", "cost", &[(0, "val |fee"), (0, "= |fee")]);
}

#[test]
fn a_parenthesized_value_inside_with_does_not_name_the_implicit_receiver() {
    let text = "class Leaf(val size: Int)\nclass Sibling(val size: Int)\nfun show(one: Leaf, sib: Sibling) = with(sib) { (one).size + size }";
    check(&[], text, &[("(one).|size", "Leaf(val |size"), ("+ |size", "Sibling(val |size")]);
    renamed(&[("Use.kt", text)], 0, "Leaf(val |size", "amount", &[(0, "Leaf(val |size"), (0, "(one).|size")]);
}

#[test]
fn a_type_argument_leaves_the_trailing_lambda_with_its_call() {
    let text = "class Page { fun put(s: String) {} }
fun <T> page(block: Page.() -> T): T = Page().block()
class Own {
    fun put(s: String) {}
    fun add(n: Int) {}
    fun a() { page<Int> { put(\"a\"); 1 } }
    fun b() = buildList<Int> { add(2) }
    fun c() = mutableListOf<Int>().apply { add(3) }
    fun List<Int>.d() { add(4) }
    fun e() { listOf(1).apply { add(5) } }
}";
    let sites = [("{ |put(\"a\")", "fun |put(s: String) {} }"), ("|add(4)", "fun |add"), ("|add(5)", "fun |add")];
    check(&[], text, &sites);
    let g = Fixture::new(&[("Use.kt", text)]).now();
    for outside in ["|add(2)", "|add(3)"] {
        assert_eq!(ask(&g, "Use.kt", text, outside), ["External"], "{outside}");
    }
}

#[test]
fn a_value_that_nothing_calls_leaves_the_call_to_a_function_further_out() {
    let text = "class Sized { val size: Int = 1; val run: (String) -> Int = { 1 } }
class Own {
    fun size(s: String) {}
    fun run(s: String) {}
    fun a(it: Sized) { it.apply { size(\"a\"); run(\"b\") } }
}";
    check(&[], text, &[("|size(\"a\")", "fun |size"), ("|run(\"b\")", "val |run")]);
}

#[test]
fn a_function_with_a_receiver_runs_behind_the_dot() {
    let text = "class Page { fun put() {} }
typealias Build = Page.() -> Unit
fun one(build: Page.() -> Unit) { Page().build() }
fun two(build: Build) { val page = Page(); page.build() }";
    let sites = [("Page().|build()", "one(|build"), ("page.|build()", "two(|build")];
    check(&[], text, &sites);
}

#[test]
fn a_label_that_nobody_follows_is_a_doubt() {
    let closed = |text: &str, marker: &str| {
        let g = Fixture::new(&[("Use.kt", text)]).now();
        references(&g, declared_in(&g, "Use.kt", text, marker), Purpose::Read, 1).is_complete()
    };
    let text = "class A(start: Long) {
    constructor(size: Int, big: Boolean = false) : this(start = 1L)
    constructor(text: String) : this(size = text.length)
}";
    check(&[], text, &[("this(|size", "constructor(|size"), ("this(|start", "class A(|start")]);
    assert!(closed(text, "constructor(|size"));
    let two = text.replace("text: String)", "text: String, size: Long)");
    assert!(!closed(&two, "constructor(|size"));
    let getter = "class R { fun go() {} }\nval R.top: Int get() { this@top.go(); return 0 }";
    check(&[], getter, &[("this@|top", "val R.|top"), ("top.|go", "fun |go")]);
    assert!(!closed("class R\nval R.top: Int = 1\nfun f(r: R) { r.on { this@top.go() } }", "val R.|top"));
}

#[test]
fn an_inherited_member_with_the_name_of_an_alias_takes_a_new_name() {
    let api = ("Api.kt", "package api\nfun go() = 1");
    let text = "package app
import api.go as mark
open class Base { fun mark() = 2 }
class Child : Base() { fun own() = mark() }
class Plain { fun other() = mark() }";
    let files = [("Use.kt", text), api];
    renamed(&files, 0, "fun |mark", "fresh", &[(0, "own() = |mark"), (0, "fun |mark")]);
}

#[test]
fn a_variable_keeps_the_type_of_its_first_value() {
    let text = "class Repo { fun save() = 1 }
class Main { private var repo = Repo()
 fun a() = repo.save()
 fun b() = this.repo.save() }
class Panel(val init: Repo.() -> Unit) { constructor(name: String, init: Repo.() -> Unit) : this(init) }
class Own { fun save() = 2
 fun a() { Panel { save() } } }";
    let sites = [("= repo.|save", "fun |save() = 1"), ("this.repo.|save", "fun |save() = 1")];
    check(&[], text, &sites);
    check(&[], text, &[("Panel { |save", "fun |save() = 1")]);
}

#[test]
fn a_lambda_behind_a_nested_interface_makes_a_value_of_it() {
    let text = "abstract class Adapter { fun interface Factory { fun make(n: Int): Int } }
fun plain() = Adapter.Factory { n -> n }";
    check(&[], text, &[("Adapter.|Factory {", "interface |Factory")]);
}

#[test]
fn an_import_from_outside_leaves_a_function_of_the_package_in_doubt() {
    let own = ("Money.kt", "package app\nclass Money\nfun max(a: Money, b: Money): Money = a");
    let is_open = |arguments: &str| {
        let user = format!("package app\nimport kotlin.math.max\nfun f(a: Money) = max({arguments})");
        let g = Fixture::new(&[own, ("Use.kt", &user)]).now();
        !references(&g, declared_in(&g, own.0, own.1, "fun |max"), Purpose::Read, 1).is_complete()
    };
    assert!(is_open("a, a"));
    assert!(!is_open("1, 2"));
}

/// `size("x")` beside `val size: Int`: a call runs a property only through `invoke`, which can stand in several places.
#[test]
fn a_property_that_is_no_function_leaves_its_calls_to_others() {
    let kit = "class Sized { val size: Int = 1 }\nfun sized(b: Sized.() -> Unit) {}\n";
    let host = "class Host { fun size(t: String) {}\n fun go() { sized { size(\"a\") } } }\n";
    let own = "class Sized { val size: Int = 1\n operator fun Int.invoke(t: String) {} }\nfun sized(b: Sized.() -> Unit) {}\n";
    let around = "operator fun Int.invoke(t: String) {}\n";
    for (text, is_known) in
        [(format!("{kit}{host}"), true), (format!("{own}{host}"), false), (format!("{kit}{around}{host}"), false)]
    {
        let g = Fixture::new(&[("Use.kt", &text)]).now();
        for declared in ["val |size", "Host { fun |size"] {
            let read = references(&g, declared_in(&g, "Use.kt", &text, declared), Purpose::Read, 1);
            assert_eq!(read.is_complete(), is_known, "{text} {declared}");
        }
    }
    let text = "class R\nval R.show: (String) -> String get() = { it }\nfun R.go() = show(\"a\")\n";
    check(&[], text, &[("= |show", "R.|show")]);
}

#[test]
fn a_function_valued_property_is_called_through_a_receiver() {
    let text = "typealias Job = () -> Unit
class Box(val run: Job) { val idle: Int = 1 }
fun use(b: Box) { b.run(); println(b.idle) }";
    let g = Fixture::new(&[("Box.kt", text)]).now();
    let graph = everything(&g);
    let calls = |name: &str| graph.iter().any(|line| line.contains(" use Calls ") && line.ends_with(name));
    assert!(calls(" run"), "{graph:?}");
    assert!(!calls(" idle"));
}

#[test]
fn a_lambda_receives_the_type_of_the_matching_secondary_constructor() {
    let text = "class Page { fun stamp() {} }\nclass Panel(b: Page.() -> Unit) { constructor(n: String, b: Page.() -> Unit) : this(b) }\nclass Host { fun mark() {}\n fun go() { Panel(\"x\") { stamp() } }\n fun two() { Panel { stamp() } } }";
    let g = Fixture::new(&[("Use.kt", text)]).now();
    let read = references(&g, declared_in(&g, "Use.kt", text, "fun |stamp"), Purpose::Read, 1);
    assert!(read.is_complete());
    assert_eq!(read.sites.len(), 2);
}

#[test]
fn a_function_call_can_bypass_a_property_before_reaching_its_package() {
    let lib = ("Ring.kt", "package app\nclass Tone { val ring: Int = 1 }\nfun tone(b: Tone.() -> Unit) {}");
    let text = "package app\nfun ring(s: String) {}\nclass Host { fun go() = tone { ring(\"T\") } }";
    check(&[lib], text, &[("tone { |ring", "fun |ring")]);
}

#[test]
fn a_number_literal_can_call_a_method_taking_a_long() {
    let text = "fun move(n: Int) {}\nclass Cursor {\n private fun move(n: Long) {}\n fun next() { move(1) }\n}";
    check(&[], text, &[("next() { |move", "private fun |move")]);
}

#[test]
fn only_the_class_can_take_super_constructor_arguments() {
    let text = "open class Parent(val level: Int)\ninterface Marker\nclass Child : Marker, Parent { constructor(i: Int) : super(level = i) }";
    check(&[], text, &[("super(|level", "val |level")]);
}

#[test]
fn a_discard_is_not_a_catch_binding() {
    let text = "fun run() { try { fail() } catch (_: Exception) {} }";
    let g = Fixture::new(&[("Use.kt", text)]).now();
    assert_eq!(ask(&g, "Use.kt", text, "catch (|_"), ["NotAReference"]);
}

#[test]
fn a_secondary_constructor_keyword_cannot_take_a_new_name() {
    let text = "class Box { constructor(n: Int) { print(n) } }";
    let files = [("Box.kt", text)];
    renamed(&files, 0, "|constructor(", "make", &[]);
    renamed(&files, 0, "constructor(|n", "size", &[(0, "constructor(|n"), (0, "print(|n")]);
}

#[test]
fn an_unconstrained_receiver_has_no_members_beyond_any() {
    let text = "private val outside = 1\nfun <T> T.value() = outside";
    let g = Fixture::new(&[("A.kt", text)]).now();
    let read = references(&g, declared_in(&g, "A.kt", text, "val |outside"), Purpose::Read, 1);
    assert!(read.is_complete());
    assert_eq!(read.sites.len(), 1);
}


#[test]
fn a_function_beside_a_property_of_its_name_is_another_thing() {
    let text = "open class Timer { private var late = false\n open fun late() = late\n fun go() = late() }\nval Int.tag get() = 1\nval String.tag get() = 2\nval b = \"x\".tag\n";
    let g = Fixture::new(&[("Use.kt", text)]).now();
    for (declared, uses) in
        [("var |late", 1), ("fun |late", 1), ("Int.|tag", 0), ("String.|tag", 1)]
    {
        let read = references(&g, declared_in(&g, "Use.kt", text, declared), Purpose::Read, 1);
        assert!(read.is_complete(), "{declared} {:?}", listed_as(&g, &read));
        assert_eq!(read.sites.len(), uses, "{declared} {:?}", listed_as(&g, &read));
    }
}

/// A whole number in the text fits a `Long`, but not before the operators of the language are asked.
#[test]
fn a_whole_number_fits_what_the_text_can_mean() {
    let text = "class Buf { fun need(n: Long) {} }\ninfix fun Int.and(other: Long): Long = 1L\nfun need(n: Int) {}
fun Buf.first() { need(3) }\nfun Buf.second(b: Int) { need(b) }\nfun third(b: Int, n: Long) = (b and 0xff) + (b.and(n))";
    check(&[], text, &[
        ("first() { |need", "Buf { fun |need"), ("Int) { |need", "1L\nfun |need"), ("(b |and 0xff", ""), ("(b.|and(n", "Int.|and"),
    ]);
}
/// A member that takes a `Byte` comes before an extension that takes an `Int`, but only for a number that is one.
#[test]
fn a_whole_number_fits_a_small_type_only_if_it_is_small() {
    let api = "class Api { fun send(n: Byte) {}\nfun size(n: Short) {}\nfun pick(n: Byte) {}\nfun pick(n: Int) {} }";
    let meant = |call: &str| {
        let text = format!("{api}\nfun Api.send(n: Int) {{}}\nfun Api.size(n: Int) {{}}\nfun Api.go(b: Int) {{ {call} }}");
        let g = Fixture::new(&[("Use.kt", &text)]).now();
        ask(&g, "Use.kt", &text, &format!("{{ |{call}"))[0].split_once(':').unwrap().1.to_string()
    };
    for call in ["send(127)", "send(-128)", "send(n = 5)", "send(0x7f)", "send(0b101)"] {
        assert_eq!(meant(call), "1:17 send", "{call}");
    }
    for call in ["send(128)", "send(-129)", "send(0xff)", "send(1_000)", "send(b)"] {
        assert_eq!(meant(call), "5:9 send", "{call}");
    }
    assert_eq!([meant("size(32_767)"), meant("size(32_768)")], ["2:5 size", "6:9 size"]);
    assert_eq!(meant("pick(5)"), "4:5 pick");
}

/// The operators of the language take numbers. What else stands behind one runs the function of the project.
#[test]
fn an_operator_of_the_language_takes_only_numbers() {
    let text = "open class Mask\nclass Bits : Mask()\ninfix fun Int.and(m: Mask) = 1\noperator fun Int.plus(m: Mask) = 2
fun go(n: Int, b: Bits, m: Mask) = listOf(n and b, n and m, n.plus(b), n and 7)";
    check(&[], text, &[
        ("n |and b", "Int.|and"), ("n |and m", "Int.|and"), ("n.|plus(b", "Int.|plus"), ("n |and 7", ""),
    ]);
}

/// Code in a companion sees the classes beside it, and code in a nested class what stands behind the name around it.
#[test]
fn a_nested_class_sees_the_static_side_of_the_one_around_it() {
    let text = "class Student(val id: Int) {\nclass Page(val key: String) {\ncompanion object { fun from(row: Student) = Page(key = row.id.toString()) }\nfun again() = count() + id }
companion object { fun count() = 1 } }";
    let sites = [
        ("= |Page(", "class |Page"),
        ("Page(|key =", "val |key"),
        ("row.|id", "val |id"),
        ("again() = |count", "fun |count"),
        ("+ |id", ""),
    ];
    check(&[], text, &sites);
}
/// Functions of two packages overload each other, so one that nobody could read leaves open which of them a call runs.
#[test]
fn an_unread_package_beside_another_leaves_a_call_open() {
    let files = [("A.kt", "package a\nclass Service(val n: Int)"), ("B.kt", "package b\nclass Before\n\"\nfun Service(s: String) = s")];
    let text = "package u\nimport a.*\nimport b.*\nfun run() = Service(\"x\")\nfun take(s: Service) {}";
    check(&files, text, &[("= |Service", ""), ("s: |Service", "A.kt#class |Service")]);
}
/// What an unread file can hold is no name of a library, and no other declaration takes its place for certain: an extension
/// that an import names, the `actual` of the nearest source set, and the class that `super` means.
#[test]
fn an_unread_file_can_hold_the_nearest_declaration() {
    let (ext, near, sink) = ("ext/Store.kt", "src/jvmMain/kotlin/Path.kt", "src/jvmMain/kotlin/Base.kt");
    let files = [
        (ext, "package ext\nfun Repo.save() {}\nclass Repo"),
        ("src/commonMain/kotlin/Path.kt", "package p\nexpect class Path { fun name(): Int }"),
        (near, "package p\nactual class Path { actual fun name() = 1 }"),
        ("src/nonAppleMain/kotlin/Path.kt", "package p\nactual class Path { actual fun name() = 2 }"),
        ("src/jvmMain/kotlin/Sink.kt", "package p\ninterface Sink { fun write() }"),
        (sink, "package p\nopen class Base { open fun write() {} }"),
    ];
    let user = "src/jvmTest/kotlin/Use.kt";
    let text = "package p\nimport ext.*\nimport ext.save\nimport far.kit\nclass Own : Base(), Sink { override fun write() { super.write() } }
fun run(path: Path, it: Repo) { path.name(); it.save(); it.kit() }";
    let sites = ["it.|save", "it.|kit", "path: |Path", "path.|name", "super.|write"];
    let all: Vec<_> = files.into_iter().chain([(user, text)]).collect();
    let mut project = Fixture::new(&all);
    let found = |g: &_| sites.map(|site| ask(g, user, text, site).join(", "));
    let whole = found(&project.now());
    assert_eq!(whole[1], "External");
    assert!(whole[2].starts_with(near) && whole[3].starts_with(near) && whole[4].starts_with(sink), "{whole:?}");
    // A file of Kotlin can belong to any package, so no import is one of a library for certain.
    for (path, at) in [(ext, &[0, 1][..]), (near, &[1, 2, 3]), (sink, &[1, 4])] {
        let now = project.edit(path, Some(super::support::UNREAD));
        let unread = found(&now);
        for (index, site) in sites.iter().enumerate() {
            let is_open = unread[index].starts_with("Unresolved(") || unread[index].starts_with("one of ")
                || unread[index].contains(" + ");
            assert_eq!(is_open, at.contains(&index), "{path} {site}: {}", unread[index]);
        }
        assert_eq!(everything(&now), everything(&project.fresh()));
        let text = files.iter().find(|(other, _)| *other == path).unwrap().1;
        assert_eq!(found(&project.edit(path, Some(text))), whole);
    }
}

/// A part of the path in an import is no argument of a call, also if nobody can follow every call of the function.
#[test]
fn a_path_says_nothing_of_a_parameter() {
    let text = "interface Files {\n  fun open(file: Int): Int\n}\n";
    let other = "import java.nio.file.OpenOption\nfun size(at: OpenOption) = at\n/** Like [Files.open]. */\nval go = Files::open\n";
    let now = Fixture::new(&[("Files.kt", text), ("Other.kt", other)]).now();
    assert_eq!(uses_of(&now, "Files.kt", text, "open(|file", Purpose::Read), Vec::<String>::new());
}
