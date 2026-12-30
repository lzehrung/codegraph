import path from "node:path";
import { describe, expect, it } from "vitest";
import { readManifest } from "../../../scripts/accuracy/jvm/answers.mjs";
import { ANSWERS, inputSha, projects } from "../../../scripts/accuracy/jvm/projects.mjs";
import { ANSWER_LIMIT, decodeAnswers, usesByDeclaration } from "../../../scripts/accuracy/shared/answers.mjs";
import { readVerifiedAnswer } from "../../../scripts/accuracy/shared/answer-cache.mjs";
import { positionKey } from "../../../scripts/accuracy/shared/scorer.mjs";

const manifest = readManifest();
function fixture(id: string) {
  const [input] = projects("", id);
  const set = manifest.sets.find((entry: { id: string }) => entry.id === id);
  const encoded = readVerifiedAnswer(path.join(ANSWERS, set.file), set.answerSha256, ANSWER_LIMIT);
  expect(set.inputSha256).toBe(inputSha(input));
  const data = decodeAnswers(encoded);
  function at(file: string, phrase: string, name: string) {
    const source = input.files[file];
    const start = source.indexOf(phrase);
    const inPhrase = phrase.indexOf(name);
    if (start < 0 || inPhrase < 0) throw new Error(`Missing ${name} in ${phrase} in ${file}`);
    const prefix = source.slice(0, start + inPhrase).split("\n");
    return [data.files.indexOf(file), prefix.length, prefix.at(-1)!.length + 1];
  }
  const lookup = (pos: number[]) => data.sites.find((site) => positionKey(site.at) === positionKey(pos));
  return { at, lookup, uses: usesByDeclaration(data.sites), diagnostics: set.diagnostics };
}

describe("independent JVM source answers", () => {
  it("maps a return's implicit label to the called function, not the anonymous lambda", () => {
    const { at, lookup, uses } = fixture("interop");
    const file = "p/PriceTools.kt";
    const target = at(file, "fun visit(", "visit");
    const call = at(file, "= visit { return@", "visit");
    const implicit = at(file, "return@visit 7", "visit");
    const explicit = at(file, "return@visit 9", "visit");
    expect(lookup(implicit)?.targets).toEqual([target]);
    expect(uses.get(positionKey(target))).toEqual([call, implicit, at(file, "= visit visit@", "visit")]);
    expect(lookup(explicit)).toMatchObject({ targets: [], reason: "outside project" });
  });

  it("binds JVM projections and docs to source declarations in both directions", () => {
    const { at, lookup, uses, diagnostics } = fixture("interop");
    const java = "p/JavaRates.java";
    const price = "p/Price.kt";
    const tools = "p/PriceTools.kt";
    const cost = at(price, "val cost", "cost");
    const getter = at(java, "int getAmount()", "getAmount");
    const getterUses = [
      at(java, "{@link #getAmount()}", "getAmount"),
      at(java, "bounded by {@link #getAmount()}", "getAmount"),
      at(java, "amount, getAmount()", "getAmount"),
      at(price, "[JavaRates.getAmount]", "getAmount"),
      at(tools, "[JavaRates.getAmount]", "getAmount"),
      at(tools, "JavaRates().amount", "amount"),
    ];
    expect(diagnostics).toBe(0);
    expect(uses.get(positionKey(getter))).toEqual(getterUses);
    expect(lookup(at(java, "new Price(2).getCost()", "getCost"))?.targets).toEqual([cost]);
    expect(lookup(at(java, "Price.bonus()", "bonus"))?.targets).toEqual([at(price, "fun bonus", "bonus")]);
    expect(lookup(at(java, "sum(1, 2)", "sum"))?.targets).toEqual([at(price, "sum(vararg values: Int)", "sum")]);
    expect(lookup(at(java, 'sum("a", "b")', "sum"))?.targets).toEqual([at(price, "sum(vararg values: String)", "sum")]);
    expect(lookup(at(java, "new Price(1).label()", "label"))?.targets).toEqual([
      at(price, "fun description", "description"),
    ]);
    expect(lookup(at(java, "Price.Companion.ordinary()", "ordinary"))?.targets).toEqual([
      at(price, "fun ordinary", "ordinary"),
    ]);
    expect(lookup(at(java, "PriceToolsKt.defaultTax()", "defaultTax"))?.targets).toEqual([
      at(tools, "fun defaultTax", "defaultTax"),
    ]);
    expect(lookup(at(java, "Tax.tax()", "tax"))?.targets).toEqual([at("p/NamedTax.kt", "fun tax", "tax")]);
    expect(lookup(at(java, "@param amount", "amount"))?.targets).toEqual([at(java, "bound(int amount)", "amount")]);
    expect(lookup(at(tools, "@param input", "input"))?.targets).toEqual([at(tools, "quoted(input:", "input")]);
  });

  it.each(["Fees.java", "Charges.kt"])("does not lose known neighbors of missing dependencies in %s", (file) => {
    const { at, lookup } = fixture("missing-packages");
    const unknown = lookup(at(file, "gateway.quote()", "quote"));
    expect(unknown).toMatchObject({ unknown: true, targets: [] });
    const declaration = file.endsWith("java") ? "int base()" : "fun base()";
    const local = at(file, declaration, "base");
    expect(lookup(at(file, "quote() + base()", "base"))?.targets).toEqual([local]);
    expect(lookup(at(file, "calculate(value)", "calculate"))).toMatchObject({ unknown: true, targets: [] });
    expect(lookup(at(file, "calculate(value) + base()", "base"))?.targets).toEqual([local]);
    expect(lookup(at(file, "peer.base()", "base"))?.targets).toEqual([local]);
  });

  it("keeps injected interface calls away from same-name decoys and the implementation declaration", () => {
    const { at, lookup, uses, diagnostics } = fixture("applications");
    const find = at("shop/QuoteRepository.java", "Quote find(String code);", "find");
    expect(diagnostics).toBe(0);
    expect(lookup(at("shop/MemoryQuotes.java", "import java.util.List", "java"))).toMatchObject({
      reason: "outside project",
      targets: [],
    });
    expect(uses.get(positionKey(find))).toEqual([
      at("shop/InvoiceService.java", "quotes.find(code)", "find"),
      at("shop/QuoteLoader.kt", "repository.find(code)", "find"),
    ]);
  });

  it("sees a static import and distinguishes constructor calls from type-only uses", () => {
    const { at, lookup, uses } = fixture("java-navigation");
    const client = "consumer/Client.java";
    const service = "api/Service.java";
    const active = at("api/Mode.java", "ACTIVE(1)", "ACTIVE");
    const utility = at("api/Extra.java", "String utility()", "utility");
    const type = at(service, "class Service", "Service");
    const ctor = at(service, "public Service()", "Service");
    const construction = at(client, "new Service()", "Service");
    expect(lookup(at(client, "import static api.Extra.utility", "utility"))?.targets).toEqual([utility]);
    expect(lookup(at(client, "String util = utility()", "utility"))?.targets).toEqual([utility]);
    expect(lookup(at(client, "import static api.Mode.ACTIVE", "ACTIVE"))?.targets).toEqual([active]);
    expect(lookup(at(client, "Mode mode = ACTIVE", "ACTIVE"))?.targets).toEqual([active]);
    expect(lookup(construction)?.targets).toEqual([type, ctor]);
    expect(uses.get(positionKey(ctor))).toEqual([construction]);
    expect(lookup(at(client, "Service service", "Service"))?.targets).toEqual([type]);
  });

  it("binds a bodyless enum constant without picking the same name in a sibling enum", () => {
    const { at, lookup, uses } = fixture("sample-java");
    const declarations = "pkg/ScopedEnums.java";
    const primary = at(declarations, "PrimaryMode {\n    Ready", "Ready");
    const secondary = at(declarations, "SecondaryMode {\n    Ready", "Ready");
    const read = at("EnumMemberAccess.java", "ScopedEnums.SecondaryMode.Ready", "Ready");
    expect(lookup(read)?.targets).toEqual([secondary]);
    expect(uses.get(positionKey(secondary))).toEqual([read]);
    expect(uses.get(positionKey(primary))).toBeUndefined();
  });
});
