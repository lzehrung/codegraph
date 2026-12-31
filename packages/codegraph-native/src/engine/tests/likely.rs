//! What go-to-definition opens where nobody can prove what a name means. What nobody has read never ends the search, while
//! lists keep the doubt.

use super::support::{declared_in, file_id, offset_of, place, uses_of, Fixture};
use crate::engine::answers::{definition, Answer, Declared, Purpose};
use crate::engine::generation::Generation;
use crate::engine::work::{counted, Work};

const OTHER: &str = "in another build";

fn shown(generation: &Generation, to: Declared) -> String {
    let facts = generation.facts(to.file).unwrap();
    let decl = &facts.decls[to.decl];
    place(generation, to.file, decl.span.start, facts.text(decl.name))
}

/// The answer for the name behind the `|` of a quote from the last file.
fn opened(files: &[(&str, &str)], quote: &str) -> String {
    opened_in(&Fixture::new(files).now(), files, quote)
}

fn opened_in(now: &Generation, files: &[(&str, &str)], quote: &str) -> String {
    let (path, text) = files[files.len() - 1];
    let file = file_id(now, path);
    let (line, column) = now.facts(file).unwrap().lines.line_and_column(offset_of(path, text, quote));
    let answer = |generation: &Generation| match definition(generation, file, line, column) {
        Answer::Found(to, ..) => shown(generation, to),
        Answer::Likely(to, _) => format!("likely {}", shown(generation, to)),
        Answer::External => "outside".into(),
        Answer::Open(reason) => format!("{reason:?}"),
        Answer::LeftOut => OTHER.into(),
        _ => "nothing".into(),
    };
    let found = answer(now);
    if found != OTHER {
        return found;
    }
    let text = |id| files.iter().find(|(path, _)| file_id(now, path) == id).map(|(_, text)| text.to_string());
    let other = now.elsewhere(file, 1).or_else(|needed| {
        now.read_elsewhere(needed.into_iter().map(|id| (id, text(id))).collect(), 1);
        now.elsewhere(file, 1)
    });
    format!("{OTHER} {}", answer(&other.unwrap()))
}

/// An expected declaration is quoted with a `|` in front of its name, behind the word for how sure the answer is.
pub(super) fn check(files: &[(&str, &str)], expected: &[(&str, &str, &str)]) {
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
fn script_enum_imports_and_implicit_apply_use_their_own_class() {
    let src = "import Mode.ONE
import Mode.TWO

enum class Mode { ONE, TWO }
class Builder {
    private var title: String = \"\"
    fun title(title: String) = apply { this.title = title }
}
val mode = ONE
fun next() = if (mode == ONE) TWO else Mode.ONE";
    for path in ["build.gradle.kts", "src/main/kotlin/Modes.kt", "Modes.kt"] {
        let rival = ("other/build.gradle.kts", "enum class Mode { TWO, ONE }");
        check(&[rival, (path, src)], &[
            ("import |Mode.ONE", "", "enum class |Mode { ONE, TWO }"),
            ("import Mode.|ONE", "", "Mode { |ONE, TWO }"),
            ("mode == |ONE", "", "Mode { |ONE, TWO }"),
            (") |TWO else", "", "ONE, |TWO }"),
            ("this.|title", "", "var |title"),
            ("this.title = |title", "", "title(|title"),
        ]);
    }
}
#[test]
fn implicit_overrides_and_imported_callbacks_need_evidence() {
    let src = "import android.widget.Checkable
import library.Callback
class Button : Checkable {
    fun attach() = object : Delegate() { fun send(event: Event) { event.isChecked = isChecked } }
    override fun isChecked(): Boolean = false
    fun onStart(action: Callback) { action() }
    fun isBusy() = false
    fun broken() = isBusy
}";
    let rival = ("Other.kt", "class Other { fun isChecked() = true; fun action() {} }");
    for path in ["Use.kt", "src/jvmMain/kotlin/Use.kt", "build.gradle.kts"] {
        let files = [rival, (path, src)];
        check(&files, &[("= |isChecked", "likely", "override fun |isChecked"), ("{ |action()", "likely", "onStart(|action"), ("= |isBusy", "UnknownName", "")]);
        let g = Fixture::new(&files).now();
        for target in ["override fun |isChecked", "onStart(|action"] {
            let decl = declared_in(&g, path, src, target);
            assert!(!crate::engine::answers::references(&g, decl, Purpose::Read, 1).is_complete());
            assert!(!crate::engine::answers::rename_references(&g, decl, "other", 1).is_complete());
        }
    }
}

#[test]
fn smart_cast_to_a_nested_sibling_can_see_the_inherited_member() {
    let src = "package demo
import demo.Host.Node.Leaf
import library.Base
class Host : Base() {
    private sealed class Node {
        class Leaf : Node()
        fun access(now: Long, modified: Boolean = false) {}
    }
    private fun use(first: Node, follow: Boolean) {
        var current: Node = first
        if (current is Leaf && follow) { current.access(now = 1L) }
    }
}";
    let rival = ("Other.kt", "package other\nclass Leaf { fun access(now: String) {} }");
    for path in ["Use.kt", "src/commonMain/kotlin/Use.kt"] {
        let common = ("lib/src/commonMain/kotlin/Base.kt", "package library\nexpect abstract class Base()");
        let jvm = ("lib/src/jvmMain/kotlin/Base.kt", "package library\nactual abstract class Base");
        check(&[rival, common, jvm, (path, src)], &[("is |Leaf", "", "class |Leaf : Node"), ("current.|access", "", "fun |access(now: Long")]);
    }
}

#[test]
fn a_second_type_test_after_a_write_refines_the_same_binding() {
    let src = "sealed class Node {
    class Leaf(val target: String) : Node()
    class Folder(val children: List<Node>, val target: Int) : Node()
    fun access(now: Long, modified: Boolean = false) {}
}
fun walk(root: Node, follow: Boolean) {
    var current: Node = root
    for (i in 1..3) {
        if (current !is Node.Folder) throw Exception()
        current = current.children[i] ?: break
        if (current is Node.Leaf && follow) {
            current.access(now = 1L)
            print(current.target)
        }
    }
}";
    for path in ["Use.kt", "src/commonMain/kotlin/Use.kt", "run.main.kts"] {
        check(&[(path, src)], &[
            ("current.|access", "", "fun |access"),
            ("current.|target", "", "class Leaf(val |target"),
            ("current.|children", "", "class Folder(val |children"),
        ]);
    }
}

#[test]
fn a_foreign_common_signature_can_disambiguate_a_sample_call() {
    let sample = "package app
import files.Path
import files.Path.Companion.toPath
fun read(path: Path) = 1
fun run() = read(\"a\".toPath())";
    let common = ("lib/src/commonMain/kotlin/Path.kt", "package files\nexpect class Path { companion object { fun String.toPath(normalize: Boolean = false): Path } }");
    let actual = ("lib/src/jvmMain/kotlin/Path.kt", "package files\nactual class Path { actual companion object { actual fun String.toPath(normalize: Boolean): Path = Path() } }");
    let rival = ("app/src/jvmMain/kotlin/Other.kt", "package app\nimport java.io.File\nfun read(file: File) = 2");
    check(&[common, actual, rival, ("app/src/jvmMain/kotlin/Use.kt", sample)], &[("run() = |read", "likely", "fun |read(path")]);
}

#[test]
fn an_imported_contract_does_not_hide_the_local_companion() {
    let src = "package app
import library.Base
private class Host : Base() {
    fun use() = ROOT
    private companion object { val ROOT = 1 }
}";
    let common = ("lib/src/commonMain/kotlin/Base.kt", "package library\nexpect abstract class Base()");
    let js = ("lib/src/jsMain/kotlin/Base.kt", "package library\nactual abstract class Base");
    let jvm = ("lib/src/jvmMain/kotlin/Base.kt", "package library\nactual abstract class Base");
    let rival = ("Other.kt", "package app\nclass Decoy { val ROOT = 2 }");
    check(&[rival, common, js, jvm, ("app/src/main/kotlin/Host.kt", src)], &[("use() = |ROOT", "likely", "val |ROOT = 1")]);
}
#[test]
fn private_companion_and_nested_interface_names_have_local_owners() {
    let src = "class Host : Outside() {
        private companion object { val ROOT = 1 }
        fun use() = ROOT
        val worker = thread { Task.End }
        fun send() = Task.End
        private sealed interface Task { data object End : Task }
    }";
    let decoy = ("Other.kt", "class Decoy { val ROOT = 2; class Task { object End } }");
    for path in ["Use.kt", "src/jvmTest/kotlin/Host.kt", "run.main.kts"] {
        check(&[decoy, (path, src)], &[
            ("use() = |ROOT", "", "val |ROOT = 1"),
            ("thread { |Task", "", "sealed interface |Task"),
            ("thread { Task.|End", "", "data object |End"),
            ("send() = |Task", "", "sealed interface |Task"),
            ("send() = Task.|End", "", "data object |End"),
        ]);
    }
}

#[test]
fn a_pattern_takes_an_element_of_a_set_even_when_a_script_leaves_the_global_open() {
    let code = "class Row { visit() {} }
export function f(rows: Set<Row>) { const [row] = rows; row.visit(); }";
    let files = [("legacy.js", "if (window.Set && ) { cache = new Set(; }"), ("app.ts", code)];
    check(&files, &[("row.|visit", "likely", "class Row { |visit")]);
}

#[test]
fn a_guard_only_fills_a_missing_type_of_the_name_it_tests() {
    let code = "class Row { visit() {} }
class Sub extends Row { visit() {} }
function f(x: unknown, rows: Sub[]) {
  if (x instanceof Row) {
    x.visit();
    rows.map(x => x.visit());
    const call = (x: any) => x.visit();
  }
  rows.map(y => { if (y instanceof Row) y.visit(); });
}";
    let sub = "extends Row { |visit";
    check(&[("app.ts", code)], &[
        ("    x.|visit", "likely", "class Row { |visit"),
        ("map(x => x.|visit", "likely", sub),
        ("any) => x.|visit", "UnknownReceiver", ""),
        ("y.|visit", "likely", sub),
    ]);
}

#[test]
fn callback_parameters_need_agreement_among_the_overloads_that_take_the_call() {
    let model = "export class Row { visit() {} }
export class Other { visit() {} }
export interface Bus {
  on(key: 'a', fn: (r: Row, o: Other) => void): void;
  on(key: 'b', fn: (r: Row, o: Row) => void): void;
  each(fn: (r: Row) => void): void;
  each(fn: (o: Other) => void, options: object): void;
}";
    let code = "import { Bus } from './model';
function f(bus: Bus) {
  bus.on('b', (same, different) => { same.visit(); different.visit(); });
  bus.each(only => only.visit(), {});
}";
    check(&[("model.ts", model), ("app.ts", code)], &[
        ("same.|visit", "likely", "class Row { |visit"),
        ("different.|visit", "UnknownReceiver", ""),
        ("only.|visit", "likely", "class Other { |visit"),
    ]);
}

#[test]
fn a_rest_pattern_does_not_restart_a_tuple_at_the_first_element() {
    let code = "class Decoy { visit() {} }
class Row { visit() {} }
function f(pair: [Decoy, Row], rows: Row[]) {
  const [, ...rest] = pair;
  rest[0].visit();
  const [, ...tail] = rows;
  tail[0].visit();
}";
    check(&[("app.ts", code)], &[
        ("rest[0].|visit", "UnknownReceiver", ""),
        ("tail[0].|visit", "", "class Row { |visit"),
    ]);
}

#[test]
fn an_imported_function_can_return_its_argument_or_an_element_of_it() {
    let model = "export function id<T>(x: T): T { return x }
export function first<T>(xs: T[]): T { return xs[0] }
export function size<T>(x: T): number { return 0 }";
    let code = "import { id, first, size } from './model';
class Row { visit() {} }
const row = new Row();
id(row).visit();
first([row]).visit();
size(row).visit();";
    let row = "class Row { |visit";
    check(&[("model.ts", model), ("app.ts", code)], &[
        ("id(row).|visit", "likely", row),
        ("first([row]).|visit", "likely", row),
        ("size(row).|visit", "outside", ""),
    ]);
}

#[test]
fn captured_local_in_a_field_initializer_keeps_a_library_base_as_a_rival() {
    let source = "import lib.Base;
class Entry {
 void go() {
  int amount = 7;
  class Local { Base field = new Base() { int read() { return amount; } }; }
 }
}";
    let files = [("Entry.java", source)];
    let at = "return |amount";
    let outer = "int |amount";
    check(&files, &[(at, "likely", outer)]);
    let g = Fixture::new(&files).now();
    let local = declared_in(&g, "Entry.java", source, outer);
    let list = crate::engine::answers::references(&g, local, Purpose::Read, 1);
    assert!(!list.is_complete());
    let edit = crate::engine::answers::rename_references(&g, local, "total", 1);
    assert!(!edit.is_complete());
    let base = ("Base.java", "package lib; public class Base { public int amount; }");
    check(&[base, files[0]], &[(at, "", "public int |amount;")]);
}

#[test]
fn capture_in_an_object_precedes_an_import_even_with_an_unread_base() {
    let source = "import okio.Buffer
import okio.ForwardingSink
import okio.buffer
class Writer {
 fun sink() = Buffer().let {
   val buffer = Buffer()
   object : ForwardingSink(buffer) {
     override fun close() { Reader.of(buffer).read() }
   }.buffer()
 }
}
object Reader { fun of(buffer: Buffer) = Reader; fun read() = 7 }";
    let files = [("Capture.kt", source)];
    check(&files, &[("Sink(|buffer", "", "val |buffer"), ("of(|buffer).read", "", "val |buffer")]);
    let g = Fixture::new(&files).now();
    let list = uses_of(&g, "Capture.kt", source, "val |buffer", Purpose::Read);
    assert_eq!(list, ["Capture.kt:7:28 buffer", "Capture.kt:8:39 buffer"]);
    let local = declared_in(&g, "Capture.kt", source, "val |buffer");
    let edit = crate::engine::answers::rename_references(&g, local, "sinkBuffer", 1);
    assert!(edit.is_complete() && edit.obstacles.is_empty(), "{:?}", super::support::listed_as(&g, &edit));
}

#[test]
fn capture_uses_the_nearest_receiver_and_then_the_enclosing_value() {
    let source = "package app
import lib.Base
import kotlin.math.max
class Owner {
 var max = 1
 fun read(max: Int) = object : Base() { fun n() = max }
 fun write() { class Local : Base() { fun set() { max = 7 } } }
 inner class Inner : Base() { fun n() = max + 1 }
}";
    let sites = [("n() = |max }", "read(|max"), ("set() { |max", "var |max"), ("n() = |max +", "var |max")];
    let mut project = Fixture::new(&[("Use.kt", source)]);
    for base in [None, Some("package lib\nopen class Base"), Some("package lib\nopen class Base { var max = 0 }"), None] {
        let files = [("Base.kt", base.unwrap_or_default()), ("Use.kt", source)];
        let g = project.edit("Base.kt", base);
        for (at, outer) in sites {
            let captured = outer == "read(|max";
            let target = if !captured && base.is_some_and(|b| b.contains("var max")) {
                declared_in(&g, "Base.kt", files[0].1, "var |max")
            } else {
                declared_in(&g, "Use.kt", source, outer)
            };
            let confidence = if !captured && base.is_none() { "likely " } else { "" };
            assert_eq!(opened_in(&g, &files, at), format!("{confidence}{}", shown(&g, target)), "{base:?}: {at}");
        }
        let fresh = super::support::everything(&project.fresh());
        assert_eq!(super::support::everything(&g), fresh);
        let (restored, stale) = super::stored::reopen(&project, &super::stored::kept(&g));
        assert!(stale.is_empty());
        assert_eq!(super::support::everything(&restored), fresh);
    }
}

#[test]
fn capture_in_java_keeps_the_uncertainty_of_an_unread_base() {
    let source = "import lib.Base;
import static java.lang.Math.max;
class Owner {
 int max; int twice(int x) { return x + x; }
 void go(int max) { new Base() { int read() { return twice(max); } }; }
 class Inner extends Base { void write() { max = 7; } }
}";
    let files = [("Owner.java", source)];
    let sites = [("twice(|max", "go(int |max"), ("return |twice", "int |twice"), ("{ |max = 7", "int |max;")];
    let g = Fixture::new(&files).now();
    for (at, outer) in sites {
        check(&files, &[(at, "likely", outer)]);
        let list = uses_of(&g, "Owner.java", source, outer, Purpose::Read);
        assert!(list.iter().any(|site| site.starts_with("OpenUse(")), "{at}: {list:?}");
    }
    let lib = ("Base.java", "package lib; public class Base { public int max; }");
    check(&[lib, files[0]], &[("twice(|max", "", "public int |max;"), ("{ |max = 7", "", "public int |max;")]);
}

#[test]
fn capture_a_read_of_a_package_value_does_not_mean_an_imported_function() {
    let own = ("App.kt", "package app\nvar max = 7");
    let lib = ("Lib.kt", "package lib\nfun max(a: Int, b: Int) = a + b");
    let user = ("Use.kt", "package app\nimport lib.max\nfun go() { max = max(1, 2); print(max) }");
    check(&[own, lib, user], &[("{ |max =", "", "var |max"), ("= |max(", "", "fun |max"), ("print(|max", "", "var |max")]);
}

#[test]
fn capture_a_non_callable_local_does_not_prove_which_receiver_handles_the_call() {
    let source = "import lib.Base
class Owner { fun total() = 7
 fun go(total: Int) = object : Base() { fun count() = total() + total } }";
    check(&[("Use.kt", source)], &[("count() = |total", "likely", "fun |total"), ("+ |total", "", "go(|total")]);
    let lib = ("Base.kt", "package lib\nopen class Base { fun total() = 5 }");
    check(&[lib, ("Use.kt", source)], &[("count() = |total", "", "fun |total() = 5"), ("+ |total", "", "go(|total")]);
}


#[test]
fn an_unread_explicit_import_keeps_compatible_package_calls_open() {
    let own = "package app\nimport ui.Modifier\nclass Gap(val size: Int)\nfun Modifier.padding(g: Gap) = this\nfun load(g: Gap) = g";
    let user = "package app\nimport ui.Modifier\nimport lib.padding\nimport lib.load\nfun card(m: Modifier) = m.padding(Gap(4))\nfun read() = load(Gap(4))";
    let files = [("Gap.kt", own), ("Use.kt", user)];
    check(&files, &[("m.|padding", "likely", "Modifier.|padding"), ("= |load", "likely", "fun |load")]);
    for (name, use_site) in [("Modifier.|padding", "Use.kt:5:27 padding"), ("fun |load", "Use.kt:6:14 load")] {
        let g = Fixture::new(&files).now();
        let list = uses_of(&g, "Gap.kt", own, name, Purpose::Read);
        assert_eq!(list, [format!("OpenUse(MayBeHidden) {use_site}")]);
    }
}

#[test]
fn matching_builtin_arguments_do_not_favour_the_package_over_an_import() {
    let own = "fun max(a: Int, b: Int) = 0";
    let user = "import kotlin.math.max\nfun main() = max(1, 2)";
    let files = [("Math.kt", own), ("Use.kt", user)];
    let g = Fixture::new(&files).now();
    assert!(!opened_in(&g, &files, "= |max").contains("Math.kt"));
    let list = uses_of(&g, "Math.kt", own, "fun |max", Purpose::Read);
    assert_eq!(list, ["OpenUse(MayBeHidden) Use.kt:2:14 max"]);
}

#[test]
fn an_unread_import_is_not_evidence_against_an_incompatible_call() {
    let own = "package app\nimport ui.Modifier\nclass Gap\nfun Modifier.padding(g: Gap) = this";
    for (argument, partial) in [("4.dp", true), ("Gap()", true), ("4", false)] {
        let user = format!("package app\nimport ui.Modifier\nimport lib.padding\nfun card(m: Modifier) = m.padding({argument})");
        let files = [("Gap.kt", own), ("Use.kt", &user)];
        let g = Fixture::new(&files).now();
        let list = uses_of(&g, "Gap.kt", own, "Modifier.|padding", Purpose::Read);
        assert_eq!(list.len(), usize::from(partial), "{user}: {list:?}");
        for reason in list {
            assert!(reason.starts_with("OpenUse(") && reason.ends_with("Use.kt:4:27 padding"), "{reason}");
        }
        let target = declared_in(&g, "Gap.kt", own, "Modifier.|padding");
        let rename = crate::engine::answers::rename_references(&g, target, "inset", 1);
        assert_eq!(rename.is_complete() && rename.obstacles.is_empty(), !partial, "{user}");
        if argument == "4.dp" {
            assert!(!opened_in(&g, &files, "m.|padding").contains("Gap.kt"));
        }
    }
}

#[test]
fn an_unread_static_import_can_compete_with_another_java_method() {
    let own = "package app; public class Local { public static int load(Row row) { return 1; } } class Row {}";
    let user = "package app; import static lib.Api.load; import static app.Local.load; class Use { int f(Row row){ return load(row); } }";
    let files = [("Local.java", own), ("Use.java", user)];
    let g = Fixture::new(&files).now();
    let list = uses_of(&g, "Local.java", own, "int |load", Purpose::Read);
    assert!(list.iter().any(|site| site.starts_with("OpenUse(") && site.ends_with(" load")), "{list:?}");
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
fn overlay_a_constructor_in_its_own_class_does_not_name_the_other_version() {
    let old = ("src/main/java/fixture/RecordAdapter.kt", "package fixture\nclass RecordAdapter<T>");
    let current = ("src/main/java16/fixture/RecordAdapter.kt", "package fixture
class RecordAdapter<T>(value: T) {
  companion object { fun take() = RecordAdapter<Int>(7) }
}");
    let caller = ("src/main/kotlin/Use.kt", "package fixture\nfun read() = RecordAdapter<Int>(7)");
    check(&[old, current], &[("take() = |RecordAdapter", "", "class |RecordAdapter<T>(value")]);
    check(&[old, current, caller], &[("read() = |RecordAdapter", "SeveralMembers", "")]);
    let base = ("src/main/java/fixture/Adapter.kt", "package fixture
open class Adapter { fun nullSafe() = this }");
    let derived = current.1.replace("(value: T)", "(value: T) : Adapter()").replace("(7)", "(7).nullSafe()");
    check(&[old, base, (current.0, &derived)], &[("(7).|nullSafe", "", "fun |nullSafe")]);
}

#[test]
fn platform_views_follow_the_actual_supertype_in_each_directory_layout() {
    for (shared, jvm) in [("common", "jvm"), ("src/commonMain/kotlin", "src/jvmMain/kotlin")] {
        let common = format!("{shared}/Api.kt");
        let actual = format!("{jvm}/Api.kt");
        let user = format!("{jvm}/Use.kt");
        let a = "package lib
expect interface Stop { fun close() }
expect interface Sink : Stop { override fun close() }
expect sealed interface Buffered : Sink
internal expect class Real : Buffered { override fun close() }";
        let b = "package lib
import java.io.Closeable
import java.io.OutputStream
import java.nio.channels.WritableByteChannel
actual typealias Stop = java.io.Closeable
actual interface Sink : Closeable { actual override fun close() }
actual sealed interface Buffered : Sink, WritableByteChannel
internal actual class Real : Buffered {
    actual override fun close() {}
    fun output(): OutputStream = object : OutputStream() {
        override fun write(n: Int) {}
        override fun close() { this@Real.close() }
    }
}";
        let c = "package lib
fun stop(b: Buffered) { b.close() }";
        let files = [(common.as_str(), a), (actual.as_str(), b)];
        check(&[files[0], files[1], (&user, c)], &[("b.|close", "", "Closeable { actual override fun |close")]);
        check(&files, &[("this@Real.|close", "", "actual override fun |close() {}")]);
    }
}

#[test]
fn member_extension_accepts_the_element_of_a_nullable_array() {
    let code = "package fixture
open class Stamp : Timeout()
class Queue {
    var size = 0
    var array = arrayOfNulls<Stamp?>(8)
    fun take(node: Stamp): Int {
        val oldSize = size
        val last = array[oldSize]!!
        return node.compareTo(last)
    }
    private inline operator fun Stamp.compareTo(other: Stamp): Int = 0
}";
    let base = ("Base.kt", "package fixture
open class Timeout");
    check(&[base, ("Queue.kt", code)], &[("node.|compareTo", "", "fun Stamp.|compareTo")]);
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
fn an_unknown_source_set_can_identify_its_own_actual_but_not_a_sibling() {
    let common = ("shared/Api.kt", "package lib\nexpect class Lock");
    let first = ("one/Api.kt", "package lib\nactual class Lock");
    let other = ("two/Api.kt", "package lib\nactual class Lock\nfun Lock.go() = 1");
    check(&[common, first, other], &[("fun |Lock", "", "actual class |Lock\nfun")]);
    let caller = ("other/Use.kt", "package lib\nfun use(l: Lock) = l");
    check(&[common, first, other, caller], &[(": |Lock", "Unsupported", "")]);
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

/// Here the argument says which method runs, and the method says what the argument is. It makes no difference where one starts.
#[test]
fn a_circle_of_types_is_the_same_from_everywhere() {
    let user = "using Package; class Row { public int Size; }
class Use { bool Read(string text, out Row row) { row = null; return true; } bool Read(Gone text, out Row row) { row = null; return true; }
int Go(Missing it) => Read(it.Text, out var found) ? found.Size : 0; }";
    let expected = [("found.|Size", "likely", "int |Size"), ("=> |Read", "likely", "bool |Read(string")];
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

/// Everything is read here, and nobody could tell which one the code means.
#[test]
fn two_usings_with_one_name_leave_no_likely_one() {
    let kits = "namespace One { class Row { } class Far { } } namespace Two { class Row { } }";
    let user = "namespace App { using One; using Two; class Use { Row row; Far far; } } class Row { }";
    let expected = [("|Row row", "MayBeHidden", ""), ("|Far far", "", "class |Far")];
    check(&[("kits.cs", kits), ("a.cs", user)], &expected);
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

#[test]
fn a_pragma_between_documentation_and_a_property_does_not_switch_builds() {
    let text = "class Item {
    /// <see cref=\"Size\"/>
#pragma warning disable CS0618
    public int Size => 1;
#pragma warning restore CS0618
}";
    check(&[("a.cs", text)], &[("cref=\"|Size", "likely", "int |Size")]);
}

/// Neither argument tokens nor a detached documentation link have an alternate set of build symbols.
#[test]
fn opaque_names_are_not_in_another_build() {
    let rust = "fn run() { custom!(key: value.name()); }";
    let kotlin = "/** [Name] */";
    assert_eq!(opened(&[("lib.rs", rust)], "value.|name"), "Unsupported");
    assert_eq!(opened(&[("Api.kt", kotlin)], "[|Name"), "Unsupported");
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
    ];
    for (quote, declared) in expected {
        assert_eq!(open(user, quote), format!("{OTHER} {declared}"), "{quote}");
    }
    // The one here needs some symbols as they are and others the other way round.
    let never = "#if false\nclass Use { int Go(Kit.Lid lid) => lid.New; }\n#endif\n";
    for (user, quote) in [(user, "Do(Lid lid) => lid.|New"), (never, "lid.|New")] {
        assert_eq!(open(user, quote), format!("{OTHER} nothing"));
    }
}

/// Whoever asks about one name in such a part asks about the next one as well, and most questions are about none.
#[test]
fn another_build_reads_each_file_once() {
    let arm = |name: &str| {
        format!("#if OLD\nclass {name} {{ Row row; int Go(int by) => by + Own; const int Own = 1; }}\n#endif\n")
    };
    let (one, two, other) = (arm("One"), arm("Two"), arm("Other"));
    let mut project = Fixture::new(&[("row.cs", "class Row { Row own; }"), ("two.cs", &two), ("one.cs", &one)]);
    let built = |now: &Generation, row: &str, two: &str, times: usize| {
        let ask = || {
            for quote in ["|Row row", "=> |by", "+ |Own"].into_iter().cycle().take(times) {
                let found = opened_in(now, &[("row.cs", row), ("two.cs", two), ("one.cs", &one)], quote);
                assert!(found.starts_with(OTHER) && found.contains(".cs:"), "{found}");
            }
        };
        counted(ask).1.get(&Work::FactsBuilt).copied().unwrap_or(0)
    };
    let now = project.now();
    let outside = counted(|| opened_in(&now, &[("row.cs", "class Row { Row own; }")], "{ |Row")).1;
    assert_eq!(outside.get(&Work::FactsBuilt), None);
    assert_eq!([1, 100].map(|times| built(&now, "class Row { Row own; }", &two, times)), [2, 0]);
    // It takes over what it has read, unless the text is another one.
    let now = project.edit("row.cs", Some("class Row { }"));
    assert_eq!(built(&now, "class Row { }", &two, 3), 0);
    let now = project.edit("two.cs", Some(&other));
    assert_eq!(built(&now, "class Row { }", &other, 3), 1);
}

/// Both nesting and chains get longer. Each extra step should take the same work, not revisit all previous ones.
#[test]
fn twice_as_many_library_steps_take_at_most_twice_as_many_lookups() {
    for nested in [false, true] {
        let reads = |n| {
            let (ty, body) = if nested {
                let body = format!("{}rows.forEach(r => r.visit()){}", "rows.forEach(rows => ".repeat(n), ")".repeat(n));
                (format!("Row[]{}", "[]".repeat(n)), body)
            } else {
                ("Row[]".into(), format!("rows{}.forEach(r => r.visit())", ".slice()".repeat(n)))
            };
            let source = format!("class Row {{ visit() {{}} }}\nfunction f(rows: {ty}) {{ {body} }}");
            let files = [("app.ts", source.as_str())];
            let now = Fixture::new(&files).now();
            let (found, counts) = counted(|| opened_in(&now, &files, "r.|visit"));
            assert_eq!(found, "likely app.ts:1:13 visit", "{body}");
            counts[&Work::TableReads]
        };
        let (one, two) = (reads(4), reads(8));
        assert!(two <= 2 * one, "{nested} {one} {two}");
    }
}

/// Whoever asks about one name of a file asks about others as well.
#[test]
fn unproven_names_are_worked_out_once() {
    let user = "using Package;
class Page { static Row Of(int by) => null; class Row { public Row Next; public int Size; }
  class Inner : Component { int Go() => Of(1).Next.Size + Of(2).Next.Next.Size; } }";
    let files = [("a.cs", user)];
    let now = Fixture::new(&files).now();
    let reads = |quote: &str| {
        let (found, counts) = counted(|| opened_in(&now, &files, quote));
        assert!(found.starts_with("likely"), "{quote}: {found}");
        counts.get(&Work::TableReads).copied().unwrap_or(0)
    };
    assert!(reads("Of(1).Next.|Size") > 0);
    assert_eq!(["|Of(2)", "Of(2).|Next", "Next.Next.|Size"].map(reads), [0; 3]);
}

/// Nobody knows what a `using` brings that only some builds have. That hides no type of the platform here.
#[test]
fn a_csharp_type_of_the_platform_is_likely_behind_an_unread_source() {
    let kit = ("kit.cs", "namespace Kit; static class Tools { public static int Age(this System.DateTime at) => 1; }");
    let user = ("a.cs", "using System; namespace Kit; class Use { DateTime at; int Go() => at.Age(); }");
    check(&[(".csproj", ""), kit, user], &[("at.|Age", "", "int |Age")]);
    check(&[(".csproj", "?"), kit, user], &[("at.|Age", "likely", "int |Age")]);
}

/// A lambda of a library alone puts no name in doubt. A receiver from outside does, because its type can have a member of
/// the name, also for an extension that is for the lambda inside.
#[test]
fn an_extension_in_a_library_lambda_keeps_the_doubt_around_it() {
    let routes = "package app\nimport server.*\nfun Route.login(n: Int) {}\nfun plain(n: Int) {}\nobject Users { val email = 1 }";
    let names = [("{ |login(1)", "fun Route.|login"), ("; |plain(2)", "fun |plain"), ("; |Users.email", "object |Users")];
    for (head, how) in [("fun main()", ""), ("fun Application.main()", "likely")] {
        let main = format!("package app\nimport server.*\n{head} {{ routing {{ login(1); plain(2); Users.email }} }}");
        let files = [("Routes.kt", routes), ("Main.kt", main.as_str())];
        let g = Fixture::new(&files).now();
        for (quote, target) in names {
            check(&files, &[(quote, how, target)]);
            let decl = declared_in(&g, "Routes.kt", routes, target);
            let list = crate::engine::answers::references(&g, decl, Purpose::Read, 1);
            assert_eq!(list.is_complete(), how.is_empty(), "{head} {target}");
            let rename = crate::engine::answers::rename_references(&g, decl, "other", 1);
            assert_eq!(rename.is_complete(), how.is_empty(), "{head} {target}");
        }
    }
}

/// Nobody can call a field, a property or a type. What a call of the name comes upon behind it is only likely: a method of a
/// type above, or one further out. For whoever only reads the name, it is the nearest one.
#[test]
fn a_csharp_call_passes_over_what_nobody_can_call() {
    let parent = "class Parent { public int Fill(int by) => by; protected int Pour(long by) => 1; private int Own(int by) => 1;
public virtual int Mix(int by) => by; }
class Middle : Parent { public new int Fill => 1; public override int Mix(int by) => 2; public class Mix2 { } }";
    let user = "class Host { static int Fill(int by) => by; static int Own(int by) => by; static int Mix2(int by) => by;
class Low : Middle { int Pour; new string Mix; int Own;
int Go(Low it, Middle other) => Fill(1) + base.Fill(2) + it.Fill(3) + other.Fill(4) + Fill + it.Fill;
int More(Low it) => Pour(1) + Pour + Mix(1) + it.Mix(2) + Own(1) + Mix2(1); } }";
    let (method, property, mixed) = ("public int |Fill(int by)", "new int |Fill =>", "override int |Mix(int by)");
    let expected = [
        ("=> |Fill(1)", "likely", method),
        ("base.|Fill(2)", "likely", method),
        ("it.|Fill(3)", "likely", method),
        ("other.|Fill(4)", "likely", method),
        ("+ |Fill +", "", property),
        ("it.|Fill;", "", property),
        ("|Pour(1)", "likely", "protected int |Pour"),
        ("+ |Pour +", "", "int |Pour;"),
        ("|Mix(1)", "likely", mixed),
        ("it.|Mix(2)", "likely", mixed),
        ("|Own(1)", "likely", "static int |Own"),
        ("|Mix2(1)", "likely", "static int |Mix2"),
    ];
    check(&[("parent.cs", parent), ("a.cs", user)], &expected);
    // Type arguments belong to a method with as many type parameters, and to no value.
    let typed = "class Up { public int Pour<T>(T by) => 1; } class Host { static int Fill<T>(T by) => 1; static int Own(int by) => by;
class Low : Up { int Fill(int by) => by; new System.Func<int, int> Pour; int Own(string by) => 1;
int Go() => Fill<int>(1) + Fill(2) + Pour<int>(3) + Pour(4) + Own<int>(5); } }";
    let expected = [
        ("|Fill<int>(1)", "likely", "int |Fill<T>"),
        ("|Fill(2)", "", "int |Fill(int by)"),
        ("|Pour<int>(3)", "likely", "int |Pour<T>"),
        ("|Pour(4)", "", "Func<int, int> |Pour;"),
        // Nobody has one with a type parameter, so the call did not follow a change yet.
        ("|Own<int>(5)", "", "int |Own(string by)"),
    ];
    check(&[("a.cs", typed)], &expected);
}

/// What the code around a name does not see hides nothing above it. What stands there is likely.
#[test]
fn a_csharp_member_that_nobody_sees_hides_none_above() {
    let kinds = "class Top { public int Wide; public class Kind { } public int High; }
class Middle : Top { protected new int Wide; protected new class Kind { } public new int High; }";
    let user = "class User { int Go(Middle it) => it.Wide + it.High; object Make() => new Middle.Kind(); }
class Low : Middle { int Go() => Wide + this.Wide; }";
    let (top, middle) = ("public int |Wide", "protected new int |Wide");
    let expected = [
        ("it.|Wide", "likely", top),
        ("it.|High", "", "public new int |High"),
        ("Middle.|Kind", "likely", "public class |Kind"),
        ("=> |Wide", "", middle),
        ("this.|Wide", "", middle),
    ];
    check(&[("kinds.cs", kinds), ("a.cs", user)], &expected);
}
