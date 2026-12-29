const JSON = "using System.Text.Json;";
/** The text of an object with a fee, which does not spell the name of the property in one piece. */
const FEE = '"{\\"F" + "ee\\":7}"';

// One declaration/receiver form crossed with each holder or expression form.
// Each program has a value worth preserving, including its observable nameof.
const MEMBERS = [
  {
    id: "partial class",
    source: "partial class Quote { public int Fee { get; } = 7; }",
    part: "partial class Quote { public int Read() => Fee; }",
    value: "new Quote().Read()",
    named: "Quote.Fee",
  },
  {
    id: "override behind interface",
    source: "interface IQuote { int Fee(); } class Quote : IQuote { public virtual int Fee() => 4; }",
    part: "class Special : Quote { public override int Fee() => 7; }",
    value: "((IQuote)new Special()).Fee()",
    named: "IQuote.Fee",
  },
  {
    id: "extension method",
    source: "class Quote {} static class Extensions { public static int Fee(this Quote quote) => 7; }",
    value: "new Quote().Fee()",
    named: "Extensions.Fee",
  },
  {
    id: "static using",
    source: "namespace Prices { static class Quote { public static int Fee() => 7; } }",
    using: "using static Prices.Quote;",
    value: "Fee()",
    named: "Fee",
  },
  {
    id: "alias",
    source: "namespace Prices { class Quote { public int Fee() => 7; } }",
    using: "using Label = Prices.Quote;",
    value: "new Label().Fee()",
    named: "Label.Fee",
  },
  {
    id: "property pattern",
    source: "record Quote(int Fee);",
    value: "new Quote(7) is { Fee: var read } ? read : 0",
    named: "Quote.Fee",
  },
  {
    id: "event",
    source: "class Quote { public event System.Action<int>? Fee; public void Send() => Fee?.Invoke(7); }",
    setup: "var quote = new Quote(); int fee = 0; quote.Fee += amount => fee = amount; quote.Send();",
    using: "#nullable enable",
    value: "fee",
    named: "Quote.Fee",
  },
  {
    id: "indexer",
    source: "class Quote { public int this[int index] => index + 6; }",
    value: "new Quote()[index: 1]",
    named: "Quote",
  },
  {
    id: "record with",
    source: "record Quote(int Fee);",
    value: "(new Quote(3) with { Fee = 7 }).Fee",
    named: "Quote.Fee",
  },
  {
    id: "generic constraint",
    source: "interface IQuote { int Fee { get; } } class Quote : IQuote { public int Fee => 7; }",
    setup: "static int Read<T>(T quote) where T : IQuote => quote.Fee;",
    value: "Read(new Quote())",
    named: "IQuote.Fee",
  },
  {
    id: "constructors",
    source:
      "partial class Quote { static Quote() { Start = 3; } static int Start; int fee; public Quote(int fee) { this.fee = fee; } }",
    part: "partial class Quote { public Quote() : this(fee: 4) { } public int Read() => fee + Start; }",
    value: "new Quote().Read()",
    named: "Quote",
  },
  {
    id: "constructor above",
    source: "class Base { public int Fee; public Base(int fee) => Fee = fee; }",
    part: "class Quote : Base { public Quote() : base(fee: 7) { } }",
    value: "new Quote().Fee",
    named: "Quote.Fee",
  },
  {
    id: "attribute",
    source:
      "class FeeAttribute : System.Attribute { public int Price; public FeeAttribute(int price) => Price = price; }",
    part: "[Fee(3, Price = 7)] class Quote { public static int Read() => ((FeeAttribute)System.Attribute.GetCustomAttribute(typeof(Quote), typeof(FeeAttribute))!).Price; }",
    value: "Quote.Read()",
    named: "FeeAttribute",
  },
  {
    id: "explicit interface",
    source:
      "interface IQuote { int Fee(int most); } class Quote : IQuote { int IQuote.Fee(int most) => most; public int Fee(int most) => 0; }",
    value: "((IQuote)new Quote()).Fee(most: 7)",
    named: "IQuote.Fee",
  },
  {
    id: "interface for an inherited member",
    source: "class Base { public int Fee() => 7; } interface IQuote { int Fee(); }",
    part: "class Quote : Base, IQuote { public int Price() => 0; }",
    value: "((IQuote)new Quote()).Fee()",
    named: "Quote.Fee",
  },
  {
    id: "default interface member",
    source: "interface IQuote { int Fee() => 4; } class Quote : IQuote { public int Fee() => 7; }",
    value: "((IQuote)new Quote()).Fee()",
    named: "IQuote.Fee",
  },
  {
    id: "partial method",
    source: "partial class Quote { int fee; partial void Fill(int by); public int Fee() { Fill(by: 7); return fee; } }",
    part: "partial class Quote { partial void Fill(int by) { fee = by; } }",
    value: "new Quote().Fee()",
    named: "Quote.Fee",
  },
  {
    id: "deconstruction",
    source: "class Quote { public void Deconstruct(out int fee, out int price) { fee = 7; price = 0; } }",
    setup: "var (one, two) = new Quote();",
    value: "one + two",
    named: "Quote.Deconstruct",
  },
  {
    id: "record parts",
    source: "record Quote(int Fee, int Price) { public int Twice => Fee * 2; }",
    setup: "var (one, two) = new Quote(Price: 1, Fee: 3);",
    value: "new Quote(3, 2) is (3, 2) ? one + two + new Quote(1, 2) { Fee = 0 }.Twice + 3 : 0",
    named: "Quote.Fee",
  },
  {
    id: "collection",
    source:
      "class Quote : System.Collections.IEnumerable { public int Fee; public void Add(int by) => Fee += by; public System.Collections.IEnumerator GetEnumerator() => null!; }",
    value: "new Quote { 3, 4 }.Fee",
    named: "Quote.Add",
  },
  {
    id: "enumerator",
    source: "class Quote { public Row GetEnumerator() => new(); }",
    part: "class Row { int fee; public bool MoveNext() => fee++ < 7; public int Current => 1; }",
    setup: "int sum = 0; foreach (var each in new Quote()) sum += each;",
    value: "sum",
    named: "Quote.GetEnumerator",
  },
  {
    id: "disposal",
    source: "ref struct Quote { public static int Fee; public void Dispose() => Fee = 7; }",
    setup: "using (var quote = new Quote()) { }",
    value: "Quote.Fee",
    named: "Quote.Dispose",
  },
  {
    id: "query of its own",
    source:
      "class Quote { public int Fee = 7; public Quote Select(System.Func<int, int> made) { Fee = made(Fee); return this; } }",
    value: "(from fee in new Quote() select fee).Fee",
    named: "Quote.Select",
  },
  {
    id: "overloads",
    source:
      "class Quote { public int Fee(object any) => 7; public int Price(int size) => 4; public int Fee(string text) => 1; }",
    value: "new Quote().Fee(1)",
    named: "Quote.Fee",
  },
  {
    id: "extension beside a member",
    source:
      "class Quote { public int Price(object any) => 4; } static class Extensions { public static int Fee(this Quote quote, int by) => by; }",
    value: "new Quote().Fee(7)",
    named: "Extensions.Fee",
  },
  {
    id: "hidden member",
    source:
      "class Base { public int Fee() => 7; public int Price() => 1; } class Quote : Base { public new int Price() => 4; }",
    value: "new Quote().Fee()",
    named: "Quote.Fee",
  },
  {
    id: "field and parameter",
    source: "class Quote { int Fee = 5; public int Read(int Price) => Fee + Price; }",
    value: "new Quote().Read(Price: 2)",
    named: "Quote.Read",
  },
  {
    id: "tuple",
    source: "class Quote { public (int Fee, int Price) Both => (3, 4); }",
    value: "new Quote().Both.Fee + new Quote().Both.Item2",
    named: "Quote.Both",
  },
  {
    id: "reflection",
    source: "class Quote { public int Fee => 7; public int Price => 1; }",
    value: '(int)typeof(Quote).GetProperty("Fee")!.GetValue(new Quote())!',
    named: "Quote.Fee",
  },
  {
    id: "dynamic",
    source: "public class Quote { public int Fee => 7; public int Price => 1; }",
    setup: "dynamic quote = new Quote();",
    value: "(int)quote.Fee",
    named: "Quote.Fee",
  },
  {
    id: "serialization",
    source: "public class Quote { public int Fee { get; set; } public int Price { get; set; } }",
    value: 'System.Text.Json.JsonSerializer.Deserialize<Quote>("{\\"Fee\\":7}")!.Fee',
    named: "Quote.Fee",
  },
  {
    id: "nested type",
    source: "class Quote { public class Fee { public int Size = 7; } public Fee Price() => new Fee(); }",
    value: "new Quote().Price().Size + new Quote.Fee().Size - 7",
    named: "Quote.Fee",
  },
  {
    id: "namespace beside a type",
    source: "namespace Shop.Prices { class Quote { public int Fee() => 7; } } namespace Shop { class Value { } }",
    using: "using Shop.Prices;",
    value: "new Quote().Fee()",
    named: "Quote.Fee",
  },
  {
    id: "type above with a type parameter",
    source: "class Shelf<T> { public T Fee = default!; public T Price(T most) => most; } class Quote : Shelf<int> { }",
    setup: "var quote = new Quote { Fee = 3 };",
    value: "quote.Fee + quote.Price(most: 4)",
    named: "Quote.Fee",
  },
  // A package finds these by their names. No text here equals one, so nothing but the type of the value says so.
  {
    id: "value from JSON",
    source: "class Quote { public int Fee { get; set; } }",
    using: JSON,
    value: `JsonSerializer.Deserialize<Quote>(${FEE})!.Fee`,
    named: "Quote.Fee",
  },
  {
    id: "value inside of one from JSON",
    source: "class Quote { public int Fee { get; set; } } class Page { public Quote[] Lines { get; set; } = []; }",
    using: JSON,
    value: `JsonSerializer.Deserialize<Page>("{\\"Lin" + "es\\":[" + ${FEE} + "]}")!.Lines.Single().Fee`,
    named: "Quote.Fee",
  },
  {
    id: "JSON for a class below",
    source: "class Paid { public int Fee { get; set; } } class Quote : Paid { }",
    using: JSON,
    value: `JsonSerializer.Deserialize<Quote>(${FEE})!.Fee`,
    named: "Quote.Fee",
  },
  {
    id: "JSON of a class below",
    source: "class Paid { } class Quote : Paid { public int Fee => 7; }",
    using: JSON,
    setup: "Paid paid = new Quote(); var text = JsonSerializer.SerializeToElement(paid, paid.GetType());",
    value: 'text.GetProperty("F" + "ee").GetInt32()',
    named: "Quote.Fee",
  },
  {
    id: "JSON through a function of the project",
    source: "class Quote { public int Fee { get; set; } }",
    part: `${JSON} static class Texts { public static T Read<T>(string text) => JsonSerializer.Deserialize<T>(text)!; }`,
    value: `Texts.Read<Quote>(${FEE}).Fee`,
    named: "Quote.Fee",
  },
  {
    id: "JSON of a value behind object",
    source: "class Quote { public int Fee => 7; } record Reply(object Body);",
    using: JSON,
    setup: "var text = JsonSerializer.SerializeToElement(new Reply(new Quote()));",
    value: 'text.GetProperty("Bo" + "dy").GetProperty("F" + "ee").GetInt32()',
    named: "Quote.Fee",
  },
  {
    id: "JSON of a value without a type",
    source: "class Quote { public int Fee => 7; }",
    using: JSON,
    setup: "var text = JsonSerializer.SerializeToElement(new { Body = new[] { new Quote() } });",
    value: 'text.GetProperty("Bo" + "dy")[0].GetProperty("F" + "ee").GetInt32()',
    named: "Quote.Fee",
  },
  {
    id: "name of an enum from text",
    source: "enum Quote { Price, Fee = 7 }",
    value: '(int)System.Enum.Parse<Quote>("F" + "ee")',
    named: "Quote.Fee",
  },
  {
    id: "property by reflection",
    source: "class Quote { public int Fee => 7; }",
    value: '(int)typeof(Quote).GetProperty("F" + "ee")!.GetValue(new Quote())!',
    named: "Quote.Fee",
  },
  {
    id: "grid of a package",
    source: "class Quote { public int Fee => 7; }",
    using: "using System.ComponentModel;",
    setup: "object quote = new Quote(); var parts = TypeDescriptor.GetProperties(new Quote());",
    value: '(int)parts["F" + "ee"]!.GetValue(quote)!',
    named: "Quote.Fee",
  },
];
const USES = {
  direct: (value) => `return (${value}).ToString();`,
  "local function": (value) => `int Value() => ${value}; return Value().ToString();`,
  closure: (value) => `System.Func<int> value = () => ${value}; return value().ToString();`,
  "LINQ query": (value) =>
    `var query = from item in new[] { ${value} } let price = item select price; return query.Single().ToString();`,
  nameof: (value, name) => `return (${value}).ToString() + ":" + nameof(${name});`,
};

export function* csharpPrograms() {
  for (const member of MEMBERS) {
    for (const [kind, use] of Object.entries(USES)) {
      const suffix = member.named.split(".").at(-1);
      const main =
        `using System.Linq;\n${member.using ?? ""}\npublic static class Entry {\n` +
        `    public static string RunCase() { ${member.setup ?? ""} ${use(member.value, member.named)} }\n}\n`;
      yield {
        id: `${member.id} | ${kind}`,
        files: {
          "Entry.cs": main,
          "Quote.cs": `${member.source}\n`,
          ...(member.part && { "Part.cs": `${member.part}\n` }),
        },
        names: ["Price", "Fee", "Value"],
        runner: "RunCase",
        prints: kind === "nameof" ? `7:${suffix}` : "7",
        ...(kind === "nameof" && { named: suffix }),
      };
    }
  }
  const readers = {
    local: ["", "dynamic x = new First(); x = new Second();", "x"],
    field: ["static dynamic Field = new First();", "Field = new Second();", "Field"],
    property: ["static dynamic Property { get; set; } = new First();", "Property = new Second();", "Property"],
    parameter: ["static string Read(dynamic x) => x.Fee().ToString();", "", null],
    result: ["static dynamic Read() => new Second();", "", "Read()"],
    array: ["", "dynamic[] x = { new First() }; x[0] = new Second();", "x[0]"],
    foreach: [
      "",
      'string result = ""; foreach (dynamic x in new[] { new Second() }) result = x.Fee().ToString();',
      "result",
    ],
    tuple: ["", "(dynamic Item, int Count) x = (new First(), 1); x.Item = new Second();", "x.Item"],
  };
  for (const [kind, [member, setup, receiver]] of Object.entries(readers)) {
    let result = "Read(new Second())";
    if (receiver !== null) result = kind === "foreach" ? receiver : `${receiver}.Fee().ToString()`;
    yield {
      id: `dynamic | ${kind}`,
      files: {
        "Quote.cs": "public class First { public int Fee() => 1; } public class Second { public int Fee() => 2; }",
        "Entry.cs": `public static class Entry { ${member} public static string RunCase() { ${setup} return ${result}; } }`,
      },
      names: ["Fee"],
      runner: "RunCase",
      prints: "2",
    };
  }
  const argumentsByKind = { lambda: "(int n) => n", "method group": "Identity", null: "null" };
  const parameters = {
    number: ["int", []],
    nullable: ["int?", ["null"]],
    sequence: ["System.Collections.Generic.IEnumerable<int>", ["null"]],
    array: ["int[]", ["null"]],
    delegate: ["System.Func<int, int>", Object.keys(argumentsByKind)],
    expression: ["System.Linq.Expressions.Expression<System.Func<int, int>>", ["lambda", "null"]],
    "custom delegate": ["Calculation", Object.keys(argumentsByKind)],
    "delegate array": ["params System.Func<int, int>[]", Object.keys(argumentsByKind)],
    object: ["object", Object.keys(argumentsByKind)],
  };
  for (const [kind, [type, accepted]] of Object.entries(parameters)) {
    for (const [argumentKind, value] of Object.entries(argumentsByKind)) {
      const alternative = argumentKind === "null" ? "object" : "System.Func<int, int>";
      yield {
        id: `extension | ${argumentKind} | ${kind}`,
        files: {
          "Quote.cs": `namespace Local { public class Quote {} public delegate int Calculation(int x);
            public static class Own { public static int Fee(this Quote quote, ${type} value) => 7; } }
            namespace Fallback { public static class Other {
            public static int Fee(this Local.Quote quote, ${alternative} value) => 9; } }`,
          "Entry.cs": `namespace Local { using Fallback; public static class Caller {
            static int Identity(int n) => n;
            public static string Run() => new Quote().Fee(${value}).ToString(); } }
            public static class Entry { public static string RunCase() => Local.Caller.Run(); }`,
        },
        names: ["Fee"],
        runner: "RunCase",
        prints: accepted.includes(argumentKind) ? "7" : "9",
      };
    }
  }
  for (const [arity, head] of ["Fee", "Fee<T>", "Fee<T, U>"].entries()) {
    for (const recovered of [false, true]) {
      const input = recovered ? head : `Nest.${head}`;
      const output = recovered ? "Fee<(T First,U Second)>" : input;
      const method = `static ${output} Pick<T,U>(${input} value, IObservable<U> other) => null;`;
      yield {
        id: `arity | ${arity} | ${recovered ? "recovered" : "nested"}`,
        files: {
          "Quote.cs": `public class Fee {} public class Fee<T> {} public class Fee<T,U> {}
            public class Nest { public class Fee {} public class Fee<T> {} public class Fee<T,U> {} }`,
          "Entry.cs": `using System; public static class Entry {
            ${method}
            static string Map<T>(string text) => text;
            static string Call(object unused, System.Reflection.MethodInfo info) => "7";
            static string Read<T,U>() => Map<(T First,U Second)>(
              Call(null,new Func<${input},IObservable<U>,${output}>(Pick<T,U>).Method));
            public static string RunCase() => Read<int,long>(); }`,
        },
        names: ["Fee", "Charge"],
        runner: "RunCase",
        prints: "7",
      };
    }
  }
  const visibilities = ["public", "private", "protected", "internal", "protected internal", "private protected"];
  for (const visibility of visibilities) {
    for (const place of ["outside", "nested", "derived", "base receiver"]) {
      for (const rival of ["overload", "extension"]) {
        const receiver = place === "derived" ? "new Derived()" : "new Quote()";
        const run = `public static string RunCase() => ${receiver}.Fee(1).ToString();`;
        const nested = place === "nested" ? `public class Entry { ${run} }` : "";
        const derived = place === "derived" || place === "base receiver";
        const outside = derived ? `public class Derived : Quote { ${run} }` : `public class Entry { ${run} }`;
        const overload = rival === "overload" ? "public int Fee(long x) => 9;" : "";
        const extension =
          rival === "extension" ? "public static class Added { public static int Fee(this Quote q, int x) => 9; }" : "";
        const canReach =
          ["public", "internal", "protected internal"].includes(visibility) ||
          place === "nested" ||
          (place === "derived" && visibility !== "private");
        yield {
          id: `access | ${visibility} | ${place} | ${rival}`,
          files: {
            "Quote.cs": `public class Quote { ${visibility} int Fee(int x) => 7; ${overload} ${nested} }\n${extension}`,
            "Entry.cs": nested ? "" : outside,
          },
          names: ["Fee", "Charge"],
          runner: "RunCase",
          prints: canReach ? "7" : "9",
        };
      }
    }
  }
}

export async function runCsharp(programs) {
  if (!programs.length) return [];
  const { runJudge } = await import("../csharp/projects.mjs");
  const sources = programs.map(({ files }) => Object.entries(files).map(([file, text]) => ({ file, text })));
  const { result } = await runJudge({ action: "run", programs: sources });
  if (result.length !== programs.length) throw new Error("Missing C# runtime results.");
  return result.map((printed) => printed ?? undefined);
}
