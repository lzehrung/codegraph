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
      };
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
