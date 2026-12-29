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
        "open class Parent(val data: Int)\nfun f(data: Int) = object : Parent(data = data) { fun answer() = data }";
    check(&[], source, &[("data = |data", "f(|data"), ("answer() = |data", "val |data")]);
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
fn an_unqualified_star_call_can_lose_to_an_absent_package_file() {
    let text = "package app\nimport lib.*\nfun read() = hit()";
    let other = ("Lib.kt", "package lib\nfun hit() = 0");
    check(&[other], text, &[("= |hit", "")]);
    check(&[other, ("Here.kt", "package app\nfun hit() = 2")], text, &[("= |hit", "Here.kt#fun |hit")]);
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
