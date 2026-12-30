import fs from "node:fs";
import { runJudge } from "../jvm/judge.mjs";

const form = (id, kinds, source, value, imports = "") => ({ id, kinds: kinds.split(" "), source, value, imports });
const use = (id, kinds, wrap) => ({ id, kinds: kinds.split(" "), wrap });

const java = {
  holders: [
    form(
      "class literal",
      "MEMBER_SELECT METHOD",
      'class Quote { String getName(){ return "bad"; } static int score(Quote q){return 0;} static int score(Class<?> c){return c.getName().equals(Quote.class.getName()) ? 7 : 0;} }',
      "Quote.score(Quote.class)",
    ),
    form(
      "qualified super",
      "MEMBER_SELECT METHOD",
      "class Price { int fee=3; int pay(){return 4;} } class Quote extends Price { int fee=2; int pay(){return 5;} class Part { int read(){return Quote.super.fee + Quote.super.pay();} } }",
      "new Quote().new Part().read()",
    ),
    form(
      "delegating record constructor",
      "RECORD VARIABLE",
      "record Quote(int fee) { Quote(String fee){this(fee.length());} }",
      'new Quote("1234567").fee()',
    ),
    {
      ...form(
        "package access",
        "PACKAGE METHOD",
        "class Quote extends combo.base.Price { public int fee(){return 5;} }",
        "new Quote().total() + new Quote().fee()",
      ),
      extra: {
        "base/Price.java":
          "package combo.base; public class Price { int fee(){return 2;} public int total(){return fee();} }",
      },
    },
    form(
      "override",
      "METHOD CLASS",
      "class Price { int fee() { return 1; } } class Quote extends Price { @Override int fee() { return 7; } }",
      "((Price)new Quote()).fee()",
    ),
    form(
      "interface bridge",
      "METHOD INTERFACE",
      "interface Price { int fee(); } class Base { public int fee() { return 7; } } class Quote extends Base implements Price {}",
      "((Price)new Quote()).fee()",
    ),
    form(
      "canonical constructor",
      "RECORD VARIABLE",
      "record Quote(int fee) { Quote(int fee) { this.fee = fee; } public int fee() { return fee; } }",
      "new Quote(7).fee()",
    ),
    form("compact constructor", "RECORD METHOD", "record Quote(int fee) { Quote { fee++; } }", "new Quote(6).fee()"),
    form(
      "field",
      "VARIABLE CLASS",
      "class Quote { int fee; Quote(int initial) { fee = initial; } }",
      "new Quote(7).fee",
    ),
    form(
      "annotation",
      "ANNOTATION ANNOTATION_TYPE",
      "@java.lang.annotation.Retention(java.lang.annotation.RetentionPolicy.RUNTIME) @interface Price { int fee() default 1; } @Price(fee = 7) class Quote {}",
      "Quote.class.getAnnotation(Price.class).fee()",
    ),
    form(
      "base collection",
      "PARAMETERIZED_TYPE ASSIGNMENT NULL_LITERAL",
      "class Price { int fee() { return 2; } } class Quote extends Price { int fee() { return 7; } static int read() { java.util.List<Price> items = new java.util.ArrayList<>(); items.add(null); Price value=null; value = new Quote(); items.set(0, value); return items.get(0).fee(); } }",
      "Quote.read()",
    ),
    form(
      "field initially null",
      "ASSIGNMENT NULL_LITERAL",
      "class Quote { Integer fee = null; int read() { fee = 7; return fee; } }",
      "new Quote().read()",
    ),
    form(
      "enum constant",
      "ENUM VARIABLE",
      "enum Quote { PAID(7); final int fee; Quote(int fee){this.fee = fee;} }",
      "Quote.PAID.fee",
    ),
    form(
      "abstract callback",
      "METHOD LAMBDA_EXPRESSION",
      "interface Price<T> { int fee(T row); } class Quote { int number=7; static int read(Price<Quote> price){ return price.fee(new Quote()); } }",
      "Quote.read(row -> row.number)",
    ),
    form(
      "overload",
      "METHOD CLASS",
      `class Quote { int fee(int n) { return n; } int fee(String n) { return 2; } }`,
      "new Quote().fee(7)",
    ),
    form(
      "inner class",
      "NEW_CLASS MEMBER_SELECT",
      `class Quote { class Part { int fee() { return 7; } } }`,
      "new Quote().new Part().fee()",
    ),
    form(
      "static nested class",
      "NEW_CLASS MODIFIERS",
      `class Quote { static class Part { int fee() { return 7; } } }`,
      "new Quote.Part().fee()",
    ),
    form(
      "static import",
      "IMPORT",
      `class Quote { static int fee() { return 7; } }`,
      "fee()",
      "import static combo.Quote.fee;",
    ),
    form(
      "generic method",
      "TYPE_PARAMETER PARAMETERIZED_TYPE",
      `class Quote { <T extends Number> int fee(java.util.List<T> values) { return values.get(0).intValue(); } }`,
      "new Quote().fee(java.util.List.of(7))",
    ),
    form("record accessor", "RECORD", `record Quote(int fee) {}`, "new Quote(7).fee()"),
    form(
      "enum body",
      "ENUM",
      `enum Quote { PAID { @Override int fee() { return 7; } }; abstract int fee(); }`,
      "Quote.PAID.fee()",
    ),
    form(
      "interface default",
      "INTERFACE",
      `interface Price { default int fee() { return 7; } } class Quote implements Price {}`,
      "new Quote().fee()",
    ),
  ],
  uses: [
    use(
      "mutated collection",
      "ASSIGNMENT NULL_LITERAL",
      (v) =>
        `java.util.List<QuoteValue> items = new java.util.ArrayList<>(); items.add(null); items.set(0,new QuoteValue(${v})); System.out.print(items.get(0).read());`,
    ),
    use(
      "stream",
      "LAMBDA_EXPRESSION MEMBER_REFERENCE",
      (v) =>
        `var items = java.util.List.of(new QuoteValue(${v})); System.out.print(items.stream().filter(x -> x.read() > 0).mapToInt(QuoteValue::read).sum());`,
    ),
    use(
      "receiver assigned later",
      "ASSIGNMENT NULL_LITERAL",
      (v) => `QuoteValue item = null; item = new QuoteValue(${v}); System.out.print(item.read());`,
    ),
    use(
      "direct",
      "COMPILATION_UNIT IDENTIFIER METHOD_INVOCATION EXPRESSION_STATEMENT PACKAGE",
      (v) => `System.out.print(${v});`,
    ),
    use("inferred local", "VARIABLE PRIMITIVE_TYPE", (v) => `var value = ${v}; System.out.print(value);`),
    use(
      "lambda",
      "LAMBDA_EXPRESSION BLOCK RETURN",
      (v) => `java.util.function.IntSupplier read = () -> { return ${v}; }; System.out.print(read.getAsInt());`,
    ),
    use(
      "method reference",
      "MEMBER_REFERENCE",
      (v) =>
        `var value = new QuoteValue(${v}); java.util.function.IntSupplier read = value::read; System.out.print(read.getAsInt());`,
    ),
  ],
};

const kotlin = {
  holders: [
    form(
      "data class",
      "CLASS PRIMARY_CONSTRUCTOR PROPERTY VALUE_PARAMETER VALUE_PARAMETER_LIST",
      "data class Quote(val fee: Int)",
      "Quote(7).fee",
    ),
    form(
      "extension function",
      "FUN DOT_QUALIFIED_EXPRESSION USER_TYPE",
      "class Quote\nfun Quote.fee(): Int = 7",
      "Quote().fee()",
    ),
    form(
      "companion",
      "OBJECT_DECLARATION CLASS_BODY MODIFIER_LIST",
      "class Quote { companion object { fun fee() = 7 } }",
      "Quote.fee()",
    ),
    form(
      "property accessor",
      "PROPERTY_ACCESSOR BACKING_FIELD",
      "class Quote { var fee = 7\n    get() = field\n}",
      "Quote().fee",
    ),
    form(
      "default and named argument",
      "VALUE_ARGUMENT_NAME VALUE_ARGUMENT VALUE_ARGUMENT_LIST",
      "fun fee(value: Int = 5, extra: Int = 2) = value + extra",
      "fee(extra = 2)",
    ),
    form("object", "OBJECT_DECLARATION", "object Quote { fun fee() = 7 }", "Quote.fee()"),
    form(
      "sealed result",
      "WHEN WHEN_ENTRY WHEN_CONDITION_IS_PATTERN SUPER_TYPE_ENTRY",
      "sealed interface Quote\ndata class Paid(val fee: Int): Quote\nobject Free: Quote\nfun read(value: Quote) = when (value) { is Paid -> value.fee; Free -> 0 }",
      "read(Paid(7))",
    ),
    form(
      "operator",
      "OPERATION_REFERENCE BINARY_EXPRESSION",
      "data class Quote(val fee: Int) { operator fun plus(extra: Int) = fee + extra }",
      "Quote(5) + 2",
    ),
    form(
      "interface delegation",
      "DELEGATED_SUPER_TYPE_ENTRY SUPER_TYPE_LIST",
      "interface Price { fun fee(): Int }\nobject Fixed: Price { override fun fee() = 7 }\nclass Quote(value: Price): Price by value",
      "Quote(Fixed).fee()",
    ),
    form("property delegation", "PROPERTY_DELEGATE", "class Quote { val fee by lazy { 7 } }", "Quote().fee"),
    form("type alias", "TYPEALIAS", "class Price(val fee: Int)\ntypealias Quote = Price", "Quote(fee = 7).fee"),
    form("enum entry", "ENUM_ENTRY", "enum class Quote(val fee: Int) { PAID(7), FREE(0) }", "Quote.PAID.fee"),
    form(
      "generic",
      "TYPE_PARAMETER TYPE_PARAMETER_LIST TYPE_ARGUMENT_LIST TYPE_PROJECTION",
      "class Quote<T>(val fee: T)",
      "Quote<Int>(7).fee",
    ),
    form(
      "constructor",
      "SECONDARY_CONSTRUCTOR CONSTRUCTOR_DELEGATION_CALL CONSTRUCTOR_DELEGATION_REFERENCE",
      "class Quote(val fee: Int) { constructor(): this(7) }",
      "Quote().fee",
    ),
    form("initializer", "CLASS_INITIALIZER", "class Quote { val fee: Int\n init { fee = 7 } }", "Quote().fee"),
    form(
      "override chain",
      "SUPER_TYPE_CALL_ENTRY SUPER_EXPRESSION BINARY_WITH_TYPE PARENTHESIZED",
      "interface Cost { fun fee(): Int }\nopen class Price: Cost { override fun fee() = 6 }\nclass Quote: Price() { override fun fee() = super.fee() + 1 }",
      "(Quote() as Cost).fee()",
    ),
    form(
      "constructor property override",
      "PROPERTY",
      "interface Cost { val fee: Int }\nclass Quote(override val fee: Int): Cost",
      "Quote(fee = 7).fee",
    ),
    form(
      "copy and destructure",
      "DESTRUCTURING_DECLARATION DESTRUCTURING_DECLARATION_ENTRY RETURN",
      "data class Quote(val fee: Int)\nfun fee(): Int { val (part) = Quote(1).copy(fee = 7); return part }",
      "fee()",
    ),
    form(
      "receiver",
      "FUNCTION_TYPE_RECEIVER THIS_EXPRESSION",
      "class Quote(val fee: Int)\nfun Quote.total(f: Quote.() -> Int) = this.f()",
      "Quote(7).total { fee }",
    ),
    form(
      "infix",
      "OPERATION_REFERENCE",
      "class Quote(val amount: Int)\ninfix fun Quote.fee(n: Int) = amount + n",
      "(Quote(5) fee 2)",
    ),
    form("invoke", "CALL_EXPRESSION", "class Quote { operator fun invoke(fee: Int) = fee }", "Quote()(7)"),
    form("extension against member", "FUN", "class Quote { fun read() = 1 }\nfun Quote.fee() = 7", "Quote().fee()"),
    form(
      "import alias",
      "IMPORT_ALIAS IMPORT_DIRECTIVE IMPORT_LIST",
      "fun fee() = 7",
      "cost()",
      "import combo.fee as cost",
    ),
    form(
      "object expression",
      "OBJECT_LITERAL",
      "interface Cost { val fee: Int }\nfun price(): Cost = object : Cost { override val fee = 7 }",
      "price().fee",
    ),
    form(
      "annotation property",
      "ANNOTATION_ENTRY CONSTRUCTOR_CALLEE",
      "annotation class Price(val fee: Int)\n@Price(fee = 7) class Quote",
      "Price(fee = 7).fee",
    ),
    form("overloads", "FUN", "class Quote { fun fee(n: Int) = n\n fun fee(n: String) = 0 }", "Quote().fee(7)"),
    form(
      "backtick and template",
      "SHORT_STRING_TEMPLATE_ENTRY STRING_TEMPLATE LONG_STRING_TEMPLATE_ENTRY",
      'fun fee(): Int { val amount = 7; val `total fee` = "$amount"; return "${`total fee`}".toInt() }',
      "fee()",
    ),
    form(
      "loop names",
      "FOR LOOP_RANGE",
      "fun fee(): Int { var sum = 0; for (item in listOf(3)) { sum += item }; for ((k, v) in listOf(1 to 3)) { sum += k + v }; return sum }",
      "fee()",
    ),
    form(
      "parent implementation",
      "SUPER_EXPRESSION",
      "open class Price { open fun fee() = 3 }\ninterface Charge { fun fee()=4 }\nclass Quote: Price(), Charge { override fun fee()=super<Price>.fee()+super<Charge>.fee() }",
      "Quote().fee()",
    ),
    form("quoted method", "FUN", "class Quote { fun `base fee`() = 7 }", "Quote().`base fee`()"),
    {
      ...form(
        "star callable",
        "IMPORT_DIRECTIVE FUN",
        "fun fee() = 2",
        "cost(5)",
        "import combo.rates.*\nimport kotlin.math.*",
      ),
      extra: { "rates/Price.kt": "package combo.rates\nfun cost(x: Int) = x + 2" },
    },
    {
      ...form(
        "callback import",
        "IMPORT_DIRECTIVE LAMBDA_ARGUMENT",
        "import combo.ui.Screen\nfun fee() = runCatching { Screen(7) }.getOrThrow()",
        "fee()",
        "",
      ),
      extra: { "Ui.kt": "package combo.ui\nfun Screen(n: Int) = n" },
    },
    {
      ...form(
        "shared classifier import",
        "IMPORT_DIRECTIVE DOT_QUALIFIED_EXPRESSION",
        "import combo.ui.Theme\nfun fee() = Theme(true) + Theme.number",
        "fee()",
        "",
      ),
      extra: {
        "Ui.kt": "package combo.ui\nfun Theme(dark:Boolean) = if (dark) 5 else 0\nobject Theme { val number=2 }",
      },
    },
    {
      ...form(
        "imported extension",
        "IMPORT_DIRECTIVE DOT_QUALIFIED_EXPRESSION",
        'import combo.ui.shout\nfun fee() = "1234567".shout()',
        "fee()",
        "",
      ),
      extra: { "Ui.kt": "package combo.ui\nfun String.shout() = length" },
    },
    form(
      "fixed method and property",
      "ANNOTATION_ENTRY",
      'class Price { @JvmName("readNumber") fun number()=7\n@get:JvmName("version") val label=number() }\nfun fee()=Price().label',
      "fee()",
    ),
    form(
      "anonymous parent",
      "OBJECT_LITERAL",
      "interface Rate { fun amount(): Int }\nfun fee() = object : Rate { override fun amount()=7 }.amount()",
      "fee()",
    ),
    form(
      "nullable result",
      "SAFE_ACCESS_EXPRESSION NULLABLE_TYPE",
      'class Leaf(val n:Int)\nclass Holder(val leaf:Leaf) { fun read()=leaf }\nfun Leaf.cost()=0\n@JvmName("nullableCost") fun Leaf?.cost()=4\nfun price(x:Leaf)=0\n@JvmName("nullablePrice") fun price(x:Leaf?)=3\nfun total(h:Holder?)=h?.leaf.cost()+price(h?.read())\nfun fee()=total(null)',
      "fee()",
    ),
    form(
      "implicit labels",
      "LABEL_QUALIFIER RETURN",
      "class Box(val n:Int)\nfun build(box:Box, f:Box.()->Int)=box.f()\nfun fee()=build(Box(7)) { return@build this@build.n }",
      "fee()",
    ),
    form(
      "explicit label",
      "LABEL LABELED_EXPRESSION",
      "fun each(block:()->Int)=block()\nfun fee()=each each@{ return@each 7 }",
      "fee()",
    ),
    form(
      "private inherited name",
      "FUN",
      "open class Rate { open fun read()=0 }\nclass Price : Rate() { private fun cost()=7\nfun amount()=cost() }\nfun fee()=Price().amount()",
      "fee()",
    ),
    form(
      "overridden overload",
      "FUN",
      'open class Price { open fun cost(n:Int)=0 }\nclass Rate : Price() { override fun cost(n:Int)=n\nfun cost(s:String)=0 }\nfun fee()=Rate().cost(7) + Rate().cost("a")',
      "fee()",
    ),
  ],
  uses: [
    use(
      "direct",
      "KT_FILE CALL_EXPRESSION PACKAGE_DIRECTIVE REFERENCE_EXPRESSION INTEGER_CONSTANT TYPE_REFERENCE",
      (v) => `print(${v})`,
    ),
    use(
      "local closure",
      "BLOCK LAMBDA_EXPRESSION FUNCTION_LITERAL FUNCTION_TYPE",
      (v) => `val read: () -> Int = { ${v} }; print(read())`,
    ),
    use("scope function", "LAMBDA_ARGUMENT", (v) => `print(QuoteValue(${v}).let { value -> value.read() })`),
    use(
      "callable reference",
      "CALLABLE_REFERENCE_EXPRESSION",
      (v) => `val read = QuoteValue(${v})::read; print(read())`,
    ),
    use("receiver closure", "LAMBDA_ARGUMENT", (v) => `print(QuoteValue(1).run { ${v} })`),
  ],
};
const families = { java, kotlin };

// One runnable scope contains every rival. Asking each name separately gives
// the holder x use x rival product without recompiling identical originals.
const kotlinRivals = [
  "Renamed", // fresh
  "fee", // holder or overload
  "near", // local
  "Alias", // import
  "read", // member or callable reference
  "adjusted", // extension
  "rival", // top-level overload
];

function* programs(language) {
  const { holders, uses } = families[language];
  for (const holder of holders) {
    for (const { id, wrap } of uses) {
      const statement = wrap(holder.value);
      const files =
        language === "java"
          ? {
              ...holder.extra,
              "Quote.java": `package combo;\n${holder.source}\n`,
              "Entry.java": `package combo;\n${holder.imports}\npublic class Entry { public static void main(String[] args) { ${statement} } }\nrecord QuoteValue(int read) {}\n`,
            }
          : {
              "Quote.kt": `package combo\n${holder.source}\n`,
              ...holder.extra,
              "Entry.kt": `package combo\nimport kotlin.collections.ArrayList as Alias\n${holder.imports}\nfun main() { val near = 1; ${statement} }\nclass QuoteValue(val number: Int) { fun read() = number }\nfun Any.adjusted() = 1\nfun rival(n: Int = 1) = n\n`,
            };
      const names = language === "java" ? ["Renamed", "fee"] : kotlinRivals;
      yield { language, id: `${holder.id} | ${id}`, files, names, runner: "main", prints: "7" };
    }
  }
}

function* javaValues() {
  const status =
    "enum Status implements Rate { PAID { public int fee(){return 7;} }, OPEN; int amount = 7; public int fee(){return amount;} }";
  for (const [id, source, value] of [
    ["entry", status, "Status.OPEN"],
    ["entry with body", status, "Status.PAID"],
    ["values", status, "Status.values()[0]"],
    ["valueOf", status, 'Status.valueOf("PAID")'],
    ["anonymous", "", "new Rate(){ int amount = 7; public int fee(){return amount;} }"],
  ]) {
    for (const [use, expression] of [
      ["field", "x.amount"],
      ["method", "x.fee()"],
      ["parameter", "total(x)"],
      ["switch", "switch(x.amount) { case 7 -> x.fee(); default -> 0; }"],
      ["collection", "java.util.List.<Rate>of(x).get(0).fee()"],
    ]) {
      const text = `package combo;
interface Rate { int fee(); }
${source}
public class Entry {
  static int total(Rate r){return r.fee();}
  public static void main(String[] args) { var x = ${value}; System.out.print(${expression}); }
}
`;
      yield {
        language: "java",
        id: `value ${id} | ${use}`,
        files: { "Entry.java": text },
        names: ["Renamed", "fee"],
        runner: "main",
        prints: "7",
      };
    }
  }
}

// Keep one declaration per program. Each independent read of it occupies a
// line of its own so the compiler and the index can be compared site by site.
function* places(language) {
  const kotlin = language === "kotlin";
  const kinds = ["local", "parameter", "field", "companion", "enum", "object", "named", "star", "package"];
  if (kotlin) kinds.push("alias", "top level");
  for (const kind of kinds) {
    const files = kotlin ? kotlinPlaces(kind) : javaPlaces(kind);
    yield { language, id: `place ${kind}`, files, names: ["Renamed"], runner: "main", prints: "7" };
  }
}

function kotlinPlaces(kind) {
  const captured = kind === "local" || kind === "parameter";
  const at = (where, text) => (kind === where ? text : "");
  const files = {};
  const imports = { named: "State.amount", star: "State.*", alias: "State.amount as input" };
  const path = imports[kind];
  if (path) files["lib/State.kt"] = "package combo.lib\nenum class State(val n: Int) { amount(7) }";
  if (kind === "package") files["Other.kt"] = "package combo\nconst val amount = 7";
  let value = "amount";
  if (kind === "object") value = "Config.amount";
  if (kind === "companion") value = "Config.amount";
  if (kind === "enum") value = "State.amount.n";
  if (path) value = kind === "alias" ? "input.n" : "amount.n";
  if (kind === "field") value = "owner.amount";
  const before = kind === "field" ? "Owner().amount" : value;
  const fixed = !captured && kind !== "field";
  let annotation = "";
  if (fixed) {
    const arg = value.replace(/\.n$/, "");
    const type = arg === value ? "Int" : "State";
    const owner = path ? "combo.lib.State" : type;
    annotation = `annotation class Mark(val num: ${owner})\n@Mark(${arg}) class Marked`;
  }
  const outer = captured
    ? ""
    : `val top = ${before}
object Singleton { val entry = ${before} }
class Holder { companion object { val entry = ${before} } }
${annotation}`;
  const enclosing = captured
    ? `fun run(${at("parameter", "amount: Int")}): Int {\n${at("local", "val amount = 7")}`
    : "";
  const setup = kind === "parameter" ? "run(7)" : "run()";
  const ending = captured
    ? `return Probe().result()\n}\nfun main() { print(${setup}) }`
    : "fun main() { print(Probe().result()) }";
  files["Entry.kt"] = `package combo
${path ? "import combo.lib." + path : ""}
${at("object", "object Config { const val amount = 7 }")}
${at("companion", "class Config { companion object { const val amount = 7 } }")}
${at("enum", "enum class State(val n: Int) { amount(7) }")}
${at("top level", "const val amount = 7")}
${at("field", "class Owner { val amount = 7 }")}
open class Parent(val first: Int)
${outer}
${enclosing}
class Probe(val start: Int = ${before}) :
    Parent(${before}) {
    ${at("field", "val owner = Owner()")}
    val member = ${value}
    init { check(${value} == 7) }
    val deferred by lazy { ${value} }
    val arm = when (start) { 7 -> ${value}; else -> 0 }
    val subject = when (${value}) { 7 -> 7; else -> 0 }
    val text = "\${${value}}"
    val run = { ${value} }
    val anon = object { val inside = ${value} }
    val calculated get() = ${value}
    fun read(x: Int = ${value}) = x
    fun give(): Int { return ${value} }
    fun index() = IntArray(8) { it }[${value}]
    fun test() = if (${value} == 7) 7 else 0
    fun result() = listOf(first, start, member, deferred, arm, subject, text.toInt(), run(), calculated, read(), give(), index(), test()).min()
}
${ending}`;
  return files;
}

function javaPlaces(kind) {
  const captured = kind === "local" || kind === "parameter";
  const at = (where, text) => (kind === where ? text : "");
  const files = {};
  const imported = kind === "named" || kind === "star";
  if (imported) files["lib/State.java"] = "package combo.lib; public enum State { amount }";
  if (kind === "package") files["Other.java"] = "package combo; class Config { static final int amount = 7; }";
  let value = "amount";
  if (["package", "companion"].includes(kind)) value = "Config.amount";
  if (kind === "object") value = "Config.INSTANCE.amount";
  if (kind === "enum") value = "State.amount.ordinal()+7";
  if (imported) value = "amount.ordinal()+7";
  if (kind === "field") value = "owner.amount";
  const before = kind === "field" ? "new Owner().amount" : value;
  let annotation = "";
  if (!captured && kind !== "field" && kind !== "object") {
    const enumeration = imported || kind === "enum";
    const type = imported ? "combo.lib.State" : "State";
    const arg = imported ? "combo.lib.State.amount" : value.split(".ordinal")[0];
    annotation = `@interface Mark { ${enumeration ? type : "int"} value() default ${arg}; }\n@Mark(${arg}) class Marked {}`;
  }
  const outer = captured
    ? ""
    : `static final int top = ${before};
static class Holder { static final int entry = ${before}; }
${annotation}`;
  const enclosing = captured
    ? `static int go(${at("parameter", "int amount")}) {\n${at("local", "int amount = 7;")}`
    : "";
  const run = kind === "parameter" ? "go(7)" : "go()";
  const result = captured ? run : "new Probe().result()";
  files["Entry.java"] = `package combo;
${imported ? "import static combo.lib.State." + (kind === "star" ? "*" : "amount") + ";" : ""}
${at("companion", "class Config { static final int amount = 7; }")}
${at("object", "class Config { static final Config INSTANCE = new Config(); final int amount = 7; }")}
${at("enum", "enum State { amount }")}
${at("field", "class Owner { int amount = 7; }")}
class Parent { int first; Parent(int n) { first = n; } }
public class Entry {
${outer}
${enclosing}
${captured ? "" : "static "}class Probe extends Parent {
    Probe() { super(${before}); }
    ${at("field", "Owner owner = new Owner();")}
    int member = ${value};
    { if (${value} != 7) throw new Error(); }
    int arm = switch (first) { case 7 -> ${value}; default -> 0; };
    int subject = switch (${value}) { case 7 -> 7; default -> 0; };
    String text = "" + (${value});
    java.util.function.IntSupplier run = () -> ${value};
    java.util.function.IntSupplier anon = new java.util.function.IntSupplier() { public int getAsInt() { return ${value}; } };
    int getValue() { return ${value}; }
    int index() { return (new int[]{0,1,2,3,4,5,6,7})[${value}]; }
    int test() { return ${value} == 7 ? 7 : 0; }
    int result() { return java.util.stream.IntStream.of(first, member, arm, subject, Integer.parseInt(text), run.getAsInt(), anon.getAsInt(), getValue(), index(), test()).min().getAsInt(); }
}
${captured ? "return new Probe().result(); }" : ""}
public static void main(String[] args) { System.out.print(${result}); }
}`;
  return files;
}

// Use the same spelling four times in one body. A safe rename must preserve
// the read, assignment, call and argument together, including inside a capture.
function* captures(language) {
  const scopes = ["local", "parameter", "field", "outer member", "top level"];
  for (const scope of scopes) {
    for (const form of ["anonymous", "inner", "local class", "lambda"]) {
      for (const base of ["Base", "Random"]) {
        for (const rival of ["single", "star", "package"]) {
          const files =
            language === "java" ? javaCapture(scope, form, base, rival) : kotlinCapture(scope, form, base, rival);
          yield {
            language,
            id: `capture ${scope} | ${form} | ${base} | ${rival}`,
            files,
            names: ["Renamed"],
            runner: "main",
            prints: "7",
          };
        }
      }
    }
  }
}

function kotlinCapture(scope, form, base, rival) {
  const at = (where) => (scope === where ? "var max = Slot()" : "");
  const parameter = scope === "parameter";
  const write = `val saved = max; ${parameter ? "" : "max = saved;"} max.n = 7;`;
  const value = "if (saved === max && check(max)) max() else 0";
  const method = `fun test(): Int { ${write} return ${value} }`;
  const enter = {
    anonymous: `return object : ${base}() { ${method} }.test()`,
    inner: `class Host { inner class Inner : ${base}() { ${method} } }; return Host().Inner().test()`,
    "local class": `class Local : ${base}() { ${method} }; return Local().test()`,
    lambda: `return ${base}().run { ${write} ${value} }`,
  };
  const imports = { single: "import kotlin.math.max", star: "import kotlin.math.*", package: "" };
  const text = `package combo
import java.util.Random
${imports[rival]}
${base === "Base" ? "open class Base" : ""}
class Slot { var n = 0; operator fun invoke() = n }
fun check(x: Slot) = x.n == 7
class Outer {
  ${at("outer member")}
  inner class Owner {
    ${at("field")}
    fun go(${parameter ? "max: Slot" : ""}): Int {
      ${at("local")}
      ${enter[form]}
    }
  }
}
fun main() { print(Outer().Owner().go(${parameter ? "Slot()" : ""})) }
`;
  const files = { "Entry.kt": text };
  if (rival === "package" || scope === "top level")
    files["Peer.kt"] =
      `package combo\n${at("top level")}\n${rival === "package" ? "fun max(a: Int, b: Int) = 0" : ""}\n`;
  return files;
}

function javaCapture(scope, form, base, rival) {
  // Java captures only effectively final locals. Write through their array,
  // and call a method of the same name in the separate method namespace.
  const at = (where) => (scope === where ? "int[] max = {0};" : "");
  const parameter = scope === "parameter";
  const assign = parameter || scope === "local" ? "" : "max = saved;";
  const body = `int[] saved = max; ${assign} max[0] = 7; return saved == max && check(max) ? max() : 0;`;
  const method = `int test() { ${body} }`;
  const enter = {
    anonymous: `return new ${base}() { ${method} }.test();`,
    inner: `class Host { class Inner extends ${base} { ${method} } } return new Host().new Inner().test();`,
    "local class": `class Local extends ${base} { ${method} } return new Local().test();`,
    lambda: `return new ${base}() { int test() { java.util.function.IntSupplier f = () -> { ${body} }; return f.getAsInt(); } }.test();`,
  };
  const imports = { single: "import static java.lang.Math.max;", star: "import static java.lang.Math.*;", package: "" };
  // A Java file can give away only a type at top level. Its static field is
  // the counterpart of the value supplied by the other Kotlin file.
  const top = scope === "top level";
  const text = `package combo;
import java.util.Random;
${imports[rival]}
${top ? "import static combo.Peer.max;" : ""}
${base === "Base" ? "class Base {}" : ""}
public class Entry {
  ${at("outer member")}
  int max() { return 7; }
  boolean check(int[] x) { return x[0] == 7; }
  class Owner {
    ${at("field")}
    int go(${parameter ? "int[] max" : ""}) {
      ${at("local")}
      ${enter[form]}
    }
  }
  public static void main(String[] args) { System.out.print(new Entry().new Owner().go(${parameter ? "new int[1]" : ""})); }
}
`;
  const files = { "Entry.java": text };
  if (rival === "package" || top)
    files["Peer.java"] =
      `package combo; ${top ? "class Peer { static int[] max = {0}; }" : ""} ${rival === "package" ? "class max {}" : ""}\n`;
  return files;
}

export function* javaPrograms() {
  yield* programs("java");
  yield* javaValues();
  yield* captures("java");
  yield* places("java");
  yield {
    language: "java",
    id: "unread import | competing single static methods",
    files: {
      "Local.java":
        "package combo; public class Local { public static int max(Row r) { return r.n(); } } record Row(int n) {}",
      "Entry.java":
        "package combo; import static java.lang.Math.max; import static combo.Local.max; public class Entry { public static void main(String[] a) { System.out.print(max(new Row(5)) + max(1, 2)); } }",
    },
    names: ["Renamed", "max"],
    runner: "main",
    prints: "7",
  };
  for (const [type, method] of [
    ["Runnable", "run"],
    ["java.util.concurrent.ThreadFactory", "newThread"],
  ]) {
    const params = method === "run" ? "" : "Runnable event";
    const arg = params ? "null" : "";
    const body = "answer = load(n) + LIMIT + twice(1);" + (params ? " return null;" : "");
    const impl = `public ${params ? "Thread" : "void"} ${method}(${params}) { ${body} }`;
    for (const [form, declaration, value] of [
      ["anonymous", "", `new ${type}() { ${impl} }`],
      ["inner", `class Inner implements ${type} { ${impl} }`, "new Inner()"],
      ["lambda", "", `(${params}) -> { ${body} }`],
    ]) {
      yield {
        language: "java",
        id: `outer members | ${form} | ${type}`,
        files: {
          "Entry.java": `package combo;
public class Entry {
  private static final int LIMIT = 3;
  private int n = 2, answer;
  private int load(int value) { return value; }
  private static int twice(int value) { return 2 * value; }
  ${declaration}
  int read() {
    ${type} listener = ${value};
    listener.${method}(${arg});
    return answer;
  }
  public static void main(String[] args) { System.out.print(new Entry().read()); }
}
`,
        },
        names: ["Renamed", "load", "twice"],
        runner: "main",
        prints: "7",
      };
    }
  }
}

// Remove one candidate set at a time. A capture still compiles, so the
// entry point checks the result of each call, including in a nested scope.
function* implicitPrograms() {
  const entry = (id, files) => ({ language: "kotlin", id, files, names: kotlinRivals, runner: "main", prints: "7" });
  yield entry("unread import | extension and package", {
    "Local.kt": "package combo\nclass Gap(val n: Int)\nfun String.repeat(gap: Gap) = gap.n\n",
    "Entry.kt":
      'package combo\nimport kotlin.text.repeat\nfun main() { print("a".repeat(Gap(5)) + "b".repeat(2).length) }\n',
  });
  yield entry("unread import | function and package", {
    "Local.kt": "package combo\nclass Row(val n: Int)\nfun max(a: Row, b: Row) = a.n + b.n\n",
    "Entry.kt": "package combo\nimport kotlin.math.max\nfun main() { print(max(Row(2), Row(3)) + max(1, 2)) }\n",
  });
  yield entry("member or extension | argument type", {
    "Entry.kt":
      'package combo\nclass Box { fun cost(n: Int) = n }\nfun Box.cost(s: String) = s.length\nfun main() { print(Box().cost(5) + Box().cost("ab")) }\n',
  });
  yield entry("outside routing | member and package", {
    "Routing.kt": `package combo.routing
class Handler { val call = 3; val application = 4 }
fun get(path: String, f: Handler.() -> Int) = Handler().f()
`,
    "Entry.kt": `package combo
import combo.routing.get
fun application() = 1
class Scope {
  fun call() = 2
  fun sum() = get("/") { call + application }
  fun check() = call() + application()
}
fun main() { val scope = Scope(); print(if (scope.check() == 3) scope.sum() else 0) }
`,
  });
  for (const [rank, winner] of ["member", "member extension", "import", "package", "top level"].entries()) {
    const present = (level, text) => (rank <= level ? text : "");
    yield entry(`bare call | ${winner}`, {
      "Library.kt": "package combo.lib\nimport combo.Box\nfun Box.fee() = 3\n",
      "Entry.kt": `package combo
${present(2, "import combo.lib.fee")}
open class Box { ${present(0, "fun fee() = 1")} }
${present(3, "fun Box.fee() = 4")}
fun fee() = 5
fun build(block: Box.() -> Int) = Box().block()
class Scope {
  ${present(1, "fun Box.fee() = 2")}
  fun Box.direct() = fee()
  fun <T : Box> T.bounded() = fee()
  fun check(box: Box): Boolean {
    var applied = 0
    box.apply { applied = fee() }
    val results = listOf(box.direct(), applied, with(box) { fee() }, box.run { fee() }, build { fee() }, box.bounded())
    return results.all { it == ${rank + 1} }
  }
}
fun main() { print(if (Scope().check(Box())) 7 else 0) }
`,
    });
  }
  for (const [form, wrap] of [
    ["outside call", (body) => `java.util.concurrent.Callable { ${body} }.call()`],
    ["outside receiver", (body) => `build { ${body} }`],
  ]) {
    let body =
      "val row: Row = Row(Prices.all()); row.n + loadRows() + service.count() + helper() + limit + amount + starred()";
    for (const depth of [1, 2]) {
      body = wrap(body);
      yield entry(`${form} | depth ${depth}`, {
        "Library.kt": "package combo.lib\nobject Prices { fun all() = 1 }\nclass Row(val n: Int)\nfun loadRows() = 1\n",
        "Star.kt": "package combo.star\nfun starred() = 1\n",
        "Entry.kt": `package combo
import combo.lib.Prices
import combo.lib.Row
import combo.lib.loadRows
import combo.star.*
fun build(block: StringBuilder.() -> Int) = StringBuilder().block()
class Service { fun count() = 1 }
fun helper() = 1
class Shop(val service: Service) {
  fun total(amount: Int): Int {
    val limit = 1
    return ${body}
  }
}
fun main() { print(Shop(Service()).total(1)) }
`,
      });
    }
  }
}

// Cross each way of obtaining a value with the same ways of consuming it.
// The compiler, not the index, decides whether a renamed program still works.
function* kotlinValues() {
  const rate = "interface Rate { val amount: Int; fun fee(): Int }";
  const members = "override val amount = 7; override fun fee() = amount";
  const status = `enum class Status : Rate { PAID { override fun fee() = 7 }, OPEN; ${members} }`;
  const object = `object : Rate { ${members} }`;
  const box = `class Box : Rate { ${members} }`;
  for (const [id, source, value] of [
    ["entry", status, "Status.OPEN"],
    ["entry with body", status, "Status.PAID"],
    ["entries", status, "Status.entries.first()"],
    ["values", status, "Status.values().first()"],
    ["valueOf", status, 'Status.valueOf("PAID")'],
    ["singleton", `object One : Rate { ${members} }`, "One"],
    ["anonymous", "", object],
    ["private object", `private val one = ${object}`, "one"],
    ["public object", `val one = ${object}`, "one"],
    ["lazy", `${box}\nval one by lazy { Box() }`, "one"],
  ]) {
    for (const [use, expression] of [
      ["property", "x.amount"],
      ["method", "x.fee()"],
      ["extension", "x.price()"],
      ["parameter", "total(x)"],
      ["when", "when (val y = x) { is Rate -> y.fee(); else -> 0 }"],
      ["collection", "listOf<Rate>(x).map { it.fee() }.first()"],
    ]) {
      const text = `package combo
${rate}
${source}
fun Rate.price() = fee()
fun total(r: Rate) = r.fee()
fun main() { val x = ${value}; print(${expression}) }
`;
      yield {
        language: "kotlin",
        id: `value ${id} | ${use}`,
        files: { "Entry.kt": text },
        names: ["Renamed", "fee"],
        runner: "main",
        prints: "7",
      };
    }
  }
}

export function* kotlinPrograms() {
  yield* programs("kotlin");
  yield* kotlinValues();
  yield* captures("kotlin");
  yield* places("kotlin");
  yield* implicitPrograms();
}

const mixedForms = [
  [
    "override chain",
    "public class Quote extends Price { @Override public int cost(){return 7;} }",
    "open class Price { open fun cost()=0 }\nclass Final:Quote() { override fun cost()=super.cost() }",
    "Final().cost()",
  ],
  [
    "named accessor",
    "class Quote { static int read(){ Custom c=new Custom(); c.writeSpecial(7); return c.readSpecial()+c.runRenamed()-Bridge.fee(); } }",
    '@file:JvmName(name="Bridge")\npackage combo\nfun fee()=7\nclass Custom { @JvmName(name="runRenamed") fun execute()=fee()\nvar special=7\n@JvmName("readSpecial") get()=field\n@JvmName(name="writeSpecial") set(value){field=value} }',
    "Quote.read()",
  ],
  [
    "implemented property",
    "class Quote implements Rate { public int getFee(){return 7;} }",
    "interface Rate { val fee:Int }\nfun cost(r:Rate)=r.fee",
    "cost(Quote())",
  ],
  [
    "boolean bean write",
    "class Quote { private boolean active; public boolean isActive(){return active;} public void setActive(boolean b){active=b;} }",
    "fun fee():Int { val q=Quote(); q.isActive=true; return if(q.isActive) 7 else 0 }",
    "fee()",
  ],
  [
    "lateinit field",
    'class Quote { static int read(){ Rates r=new Rates(); r.token="123"; r.setToken(r.token+"4567"); return r.getToken().length(); } }',
    "class Rates { lateinit var token: String }",
    "Quote.read()",
  ],
  [
    "Java bean",
    "class Quote { private int fee; public int getFee() { return fee; } public void setFee(int next) { fee = next; } }",
    "",
    "Quote().apply { fee = 7 }.fee",
  ],
  ["Java record", "record Quote(int fee) {}", "", "Quote(7).fee"],
  [
    "Java SAM",
    "class Quote { interface Price { int fee(int base); } static int read(Price price) { return price.fee(6); } }",
    "",
    "Quote.read { base -> base + 1 }",
  ],
  ["Kotlin facade", "class Quote { static int read() { return RatesKt.fee(); } }", "fun fee() = 7", "Quote.read()"],
  [
    "JVM names",
    "class Quote { static int read() { return NamedRates.readFee(); } }",
    '@file:JvmName("NamedRates")\npackage combo\n@JvmName("readFee") fun fee() = 7',
    "Quote.read()",
  ],
  [
    "Companion and static bridge",
    "class Quote { static int read() { return Rates.fee() + Rates.Companion.extra(); } }",
    "class Rates { companion object { @JvmStatic fun fee() = 5; fun extra() = 2 } }",
    "Quote.read()",
  ],
  [
    "Kotlin object",
    "class Quote { static int read() { return Rates.INSTANCE.fee(); } }",
    "object Rates { fun fee() = 7 }",
    "Quote.read()",
  ],
  [
    "Kotlin property getter",
    "class Quote { static int read() { return new Rates(7).getFee(); } }",
    "data class Rates(val fee: Int)",
    "Quote.read()",
  ],
  ["Java constant", "class Quote { static final int FEE = 7; }", "", "Quote.FEE"],
  ["Java nested class", "class Quote { static class Price { int fee() { return 7; } } }", "", "Quote.Price().fee()"],
  ["Java enum", "enum Quote { PAID; int fee() { return 7; } }", "", "Quote.PAID.fee()"],
  [
    "Java boolean property",
    "class Quote { public boolean isPaid() { return true; } }",
    "",
    "if (Quote().isPaid) 7 else 0",
  ],
  [
    "Java static overloads",
    "class Quote { static int read(int n) { return n; } static int read(String s) { return 0; } }",
    "",
    "Quote.read(7)",
  ],
  [
    "Java default method",
    "interface Price { default int fee() { return 7; } } class Quote implements Price {}",
    "",
    "Quote().fee()",
  ],
  [
    "Java exception",
    "class Quote extends Exception { int fee() { return 7; } }",
    "",
    "try { throw Quote() } catch (q: Quote) { q.fee() }",
  ],
  ["Java annotation", "@interface Quote { int fee(); }", "", "Quote(fee = 7).fee"],
  [
    "Java SAM member",
    "class Quote { interface Rate { int get(Quote row); } int fee() {return 7;} static int pay(Rate rate) { return rate.get(new Quote()); } }",
    "",
    "Quote.pay { it.fee() }",
  ],
  ["Java inherited field", "class Price { int fee = 7; } class Quote extends Price {}", "", "Quote().fee"],
  [
    "Java static import",
    "class Quote { public static int fee() { return 7; } }",
    "",
    "fee()",
    "import combo.Quote.fee",
  ],
  ["Java aliased class", "class Quote { int fee() { return 7; } }", "", "Rate().fee()", "import combo.Quote as Rate"],
  [
    "Kotlin field",
    "class Quote { static int read() { return Rates.fee; } }",
    "object Rates { @JvmField val fee = 7 }",
    "Quote.read()",
  ],
  [
    "Kotlin overloaded function",
    "class Quote { static int read() { return RatesKt.cost(); } }",
    "@JvmOverloads fun cost(fee: Int = 7) = fee",
    "Quote.read()",
  ],
  [
    "Kotlin setter",
    "class Quote { static int read() { var r = new Rates(); r.setFee(7); return r.getFee(); } }",
    "class Rates { var fee = 0 }",
    "Quote.read()",
  ],
  [
    "Kotlin constant",
    "class Quote { static int read() { return Rates.FEE; } }",
    "class Rates { companion object { const val FEE = 7 } }",
    "Quote.read()",
  ],
  [
    "Kotlin named getter",
    "class Quote { static int read() { return new Rates().paid(); } }",
    'class Rates { @get:JvmName("paid") val fee = 7 }',
    "Quote.read()",
  ],
  [
    "Kotlin nullable overload",
    "class Quote { static int read() { return RatesKt.cost(Integer.valueOf(7)); } }",
    "fun cost(fee: Int?) = fee ?: 0\nfun cost(fee: Int) = 0",
    "Quote.read()",
  ],
  [
    "Kotlin import",
    "import static combo.RatesKt.cost; class Quote { static int read() { return cost(); } }",
    "fun cost() = 7",
    "Quote.read()",
  ],
  [
    "Kotlin annotation",
    "@Rates(fee = 7) class Quote { static int read() { return Quote.class.getAnnotation(Rates.class).fee(); } }",
    "annotation class Rates(val fee: Int)",
    "Quote.read()",
  ],
  [
    "Kotlin internal member",
    "class Quote { static int read() { return new Rates().cost$main(); } }",
    "class Rates { internal fun cost() = 7 }",
    "Quote.read()",
  ],
];

export function* mixedJvmPrograms() {
  for (const [id, java, kotlin, value, imports = ""] of mixedForms) {
    for (const [use, statement] of [
      ["direct", `print(${value})`],
      ["receiver", `print(Unit.run { ${value} })`],
      ["lazy", `val price by lazy { ${value} }; print(price)`],
      ["closure", `val cost = { ${value} }; print(cost())`],
    ]) {
      const files = {
        "Quote.java": `package combo;\n${java}\n`,
        "Entry.kt": `package combo\n${imports}\nfun main() { ${statement} }\n`,
      };
      if (kotlin) files["Rates.kt"] = `${kotlin.startsWith("@file:") ? "" : "package combo\n"}${kotlin}\n`;
      yield {
        language: "kotlin",
        id: `${id} | ${use}`,
        files,
        names: ["Renamed", "fee", "cost"],
        runner: "main",
        prints: "7",
      };
    }
  }
}

// ElementKind is the declaration inventory. Tree.Kind below is the independent syntax inventory:
// e.g. a field, a formal parameter and a local variable have the same tree kind.
async function verifyMembers(toolchain) {
  const source = `import javax.lang.model.element.ElementKind;
public class Members {
  public static void main(String[] args) {
    for (var kind : ElementKind.values()) System.out.println(kind.name());
  }
}`;
  const [inventory] = await runJudge(toolchain, "run", [
    { id: "member-kinds", entry: "Members", files: { "Members.java": source } },
  ]);
  if (!inventory.printed) throw new Error("The JDK did not list its element kinds.");
  const kinds = new Set(inventory.printed.trim().split(/\s+/));
  const declarations = {
    ANNOTATION_TYPE: "annotation",
    CLASS: "field",
    CONSTRUCTOR: "canonical constructor",
    ENUM: "enum constant",
    ENUM_CONSTANT: "enum constant",
    FIELD: "field",
    INTERFACE: "interface bridge",
    METHOD: "override",
    PARAMETER: "canonical constructor",
    RECORD: "compact constructor",
    RECORD_COMPONENT: "record accessor",
    TYPE_PARAMETER: "generic method",
    LOCAL_VARIABLE: "field initially null",
  };
  for (const [kind, holder] of Object.entries(declarations)) {
    if (!kinds.delete(kind) || !java.holders.some(({ id }) => id === holder))
      throw new Error(`No Java program for ${kind}: ${holder}`);
  }
  // Not members: scopes and modules; variables introduced by control flow; unnamed initializers and unknown elements.
  for (const kind of [
    "PACKAGE",
    "MODULE",
    "EXCEPTION_PARAMETER",
    "RESOURCE_VARIABLE",
    "BINDING_VARIABLE",
    "INSTANCE_INIT",
    "STATIC_INIT",
    "OTHER",
  ]) {
    if (!kinds.delete(kind)) throw new Error(`Stale Java element kind ${kind}`);
  }
  if (kinds.size) throw new Error(`Uncovered Java element kinds: ${[...kinds].join(", ")}`);
}

/** A new compiler node kind must be assigned to a form or excluded explicitly. */
export async function verifyJvmKinds(toolchain) {
  await verifyMembers(toolchain);
  const all = await runJudge(toolchain, "kinds");
  const excluded = JSON.parse(fs.readFileSync(new URL("./jvm-kinds.json", import.meta.url), "utf8"));
  for (const [language, { holders, uses }] of Object.entries(families)) {
    const actual = new Set(all.filter(([lang]) => lang === language).map(([, kind]) => kind));
    const covered = new Set([...holders, ...uses].flatMap(({ kinds }) => kinds));
    for (const [reason, kinds] of Object.entries(excluded[language])) {
      if (!reason || !kinds.length) throw new Error(`Missing ${language} node-kind exclusion reason.`);
      for (const kind of kinds.split(" ")) {
        if (covered.has(kind)) throw new Error(`Duplicate ${language} node-kind registration: ${kind}`);
        covered.add(kind);
      }
    }
    const missed = [...actual].filter((kind) => !covered.has(kind));
    const stale = [...covered].filter((kind) => !actual.has(kind));
    if (missed.length || stale.length)
      throw new Error(`${language} node kinds: missing reasons or programs ${missed}; obsolete ${stale}`);
  }
}

function combined(programs) {
  const files = {};
  const launches = programs.map(({ language, files: source }, index) => {
    const namespace = `combo${index}`;
    for (const [file, text] of Object.entries(source))
      files[`${namespace}/${file}`] = text.replace(/\bcombo\b/g, namespace);
    const entry = language === "java" ? "Entry" : "EntryKt";
    return `run("${namespace}.${entry}");`;
  });
  files["RunCases.java"] = `import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
public class RunCases {
    public static void main(String[] args) { ${launches.join(" ")} }
    static void run(String entry) {
        var previous = System.out;
        var output = new ByteArrayOutputStream();
        try {
            System.setOut(new PrintStream(output, true, StandardCharsets.UTF_8));
            Class.forName(entry).getMethod("main", String[].class).invoke(null, (Object) new String[0]);
            previous.println(Base64.getEncoder().encodeToString(output.toByteArray()));
        } catch (ReflectiveOperationException | LinkageError error) {
            previous.println("!");
        } finally {
            System.setOut(previous);
        }
    }
}
`;
  return { id: "jvm-runtime", files, entry: "RunCases" };
}

/** Compile independent packages together; bisect compilation failures to isolate the changed program. */
export async function runJvm(toolchain, cases) {
  const results = [];
  let batches = [];
  // A Kotlin compiler startup dominates small batches. Bound the number of
  // files per invocation while sharing it across independent packages.
  const size = cases[0]?.language === "kotlin" ? 96 : 24;
  for (let first = 0; first < cases.length; first += size)
    batches.push({ first, cases: cases.slice(first, first + size) });
  while (batches.length) {
    const active = batches;
    batches = [];
    const outcome = await runJudge(
      toolchain,
      "run",
      active.map((batch) => combined(batch.cases)),
    );
    for (const [index, { first, cases }] of active.entries()) {
      const printed = outcome[index].printed;
      if (printed !== undefined) {
        const strings = printed.split("\n").slice(0, -1);
        if (strings.length !== cases.length) throw new Error("The JVM runtime harness did not return every program.");
        strings.forEach((text, i) => {
          results[first + i] = text === "!" ? undefined : Buffer.from(text, "base64").toString("utf8");
        });
      } else if (cases.length === 1) results[first] = undefined;
      else {
        const middle = cases.length >>> 1;
        batches.push({ first, cases: cases.slice(0, middle) }, { first: first + middle, cases: cases.slice(middle) });
      }
    }
  }
  return results;
}
