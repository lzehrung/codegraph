import fs from "node:fs";
import { runJudge } from "../jvm/judge.mjs";

const form = (id, kinds, source, value, imports = "") => ({ id, kinds: kinds.split(" "), source, value, imports });
const use = (id, kinds, wrap) => ({ id, kinds: kinds.split(" "), wrap });

const java = {
  holders: [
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
  ],
};
const families = { java, kotlin };

function* programs(language) {
  const { holders, uses } = families[language];
  for (const holder of holders) {
    for (const { id, wrap } of uses) {
      const statement = wrap(holder.value);
      const files =
        language === "java"
          ? {
              "Quote.java": `package combo;\n${holder.source}\n`,
              "Entry.java": `package combo;\n${holder.imports}\npublic class Entry { public static void main(String[] args) { ${statement} } }\nrecord QuoteValue(int read) {}\n`,
            }
          : {
              "Quote.kt": `package combo\n${holder.source}\n`,
              "Entry.kt": `package combo\nfun main() { ${statement} }\nclass QuoteValue(val number: Int) { fun read() = number }\n`,
            };
      yield { language, id: `${holder.id} | ${id}`, files, names: ["Renamed", "fee"], runner: "main", prints: "7" };
    }
  }
}
export const javaPrograms = () => programs("java");
export const kotlinPrograms = () => programs("kotlin");

const mixedForms = [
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
];

export function* mixedJvmPrograms() {
  for (const [id, java, kotlin, value] of mixedForms) {
    for (const [use, statement] of [
      ["direct", `print(${value})`],
      ["receiver", `print(Unit.run { ${value} })`],
    ]) {
      const files = {
        "Quote.java": `package combo;\n${java}\n`,
        "Entry.kt": `package combo\nfun main() { ${statement} }\n`,
      };
      if (kotlin) files["Rates.kt"] = `${kotlin.startsWith("@file:") ? "" : "package combo\n"}${kotlin}\n`;
      yield { language: "kotlin", id: `${id} | ${use}`, files, names: ["Renamed", "fee"], runner: "main", prints: "7" };
    }
  }
}

/** A new compiler node kind must be assigned to a form or excluded explicitly. */
export async function verifyJvmKinds(toolchain) {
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
  for (let first = 0; first < cases.length; first += 24) batches.push({ first, cases: cases.slice(first, first + 24) });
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
