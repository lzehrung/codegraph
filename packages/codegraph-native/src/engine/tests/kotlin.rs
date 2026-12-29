//! Kotlin declarations, their visibility, and the boundary between source sets.
use super::stored::{kept, reopen};
use super::support::{ask, everything, uses_of, Fixture};
use crate::engine::answers::Purpose;

fn check(others: &[(&str, &str)], text: &str, sites: &[(&str, &str)]) {
    let files: Vec<_> = others.iter().copied().chain([("Use.kt", text)]).collect();
    let g = Fixture::new(&files).now();
    for &(site, target) in sites {
        let found = ask(&g, "Use.kt", text, site);
        if target.is_empty() {
            assert!(
                matches!(&found[..],[one] if one.starts_with("Unresolved(") || one.starts_with("Ambiguous(")),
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
    check(&files, "package app\nimport absent.Item\nfun f(x: Item) = x", &[("x: |Item", "")]);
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
            ("b.|size", ""),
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
    let text = "class Writer { fun value(value: Int) = value(value) }";
    check(&[], text, &[("= |value(", ""), ("= value(|value", "fun value(|value")]);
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
fn a_local_function_cannot_borrow_a_missing_base_method() {
    let text = "fun run() = 0\nclass Example : Unknown() { fun f() = run() }";
    check(&[], text, &[("f() = |run", "")]);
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
    check(&[], source, &[("= |size)", ""), ("= |n\nfun", "take(|n"), ("{ |it", ""), ("+ |n", "Int, |n")]);
}

#[test]
fn a_receiver_default_cannot_take_a_member_from_the_enclosing_class() {
    let source = "class Outer { val size = 5\n fun ByteArray.first(n: Int = size) = n }";
    check(&[], source, &[("= |size)", ""), ("= |n }", "first(|n")]);
}

#[test]
fn ordinary_types_precede_defaults_but_a_missing_import_is_not_a_default() {
    let lib = [("K.kt", "package kotlin\nclass Width"), ("Mine.kt", "package app\nclass Width")];
    check(&lib, "package app\nfun own(x: Width) = x", &[("x: |Width", "Mine.kt#class |Width")]);
    check(&lib, "package user\nfun fallback(x: Width) = x", &[("x: |Width", "K.kt#class |Width")]);
    check(&lib, "package user\nimport absent.Width\nfun blocked(x: Width) = x", &[("x: |Width", "")]);
}

#[test]
fn unsupported_forms_do_not_credit_neighbors_with_the_same_spelling() {
    for (body, at) in [
        ("fun read(x: Any) = when (x) { is A if name -> 1; else -> 2 }", "if |name"),
        ("context(name: A) fun read() = name", "= |name"),
        ("val data: List<Int>\n field = name()", "= |name"),
        ("fun read(flag: Boolean) { if(flag) for(name in items)\n println(name) }", "println(|name"),
    ] {
        let source = format!("val name = 1\n{body}");
        check(&[], &source, &[(at, "")]);
    }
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
