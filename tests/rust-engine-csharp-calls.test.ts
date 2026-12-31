/**
 * What every consumer says about a C# name that something nearer has as well, or can have: definition, list, call edges and
 * rename. The rules have their tests in `engine/tests/csharp.rs` and `engine/tests/csharp_members.rs`.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { goToDefinition, type ProjectIndex } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { markedSource, type MarkedSource } from "./helpers/marked-source.js";
import {
  coldSnapshot,
  probeAnswers,
  REOPENED,
  requestAt,
  siteOf,
  snapshotOf,
  WARM_BUILDS,
  type Site,
} from "./helpers/warm-builds.js";

type Asked = { uses: readonly Site[]; declarations: readonly Site[] };

/** Nobody can tell what this file brings to the project. */
const UNREAD_IMPORT = '<Project><Import Project="$(Far)/far.props" /></Project>\n';

let root: string;

beforeEach(async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  root = await createTempProjectRoot("cg-rust-csharp-calls-", []);
});

afterEach(() => {
  closeDiskCacheDatabase(root);
  clearMemoryCache();
  vi.unstubAllEnvs();
});

/** Writes files, or deletes those without a text. */
async function write(files: Readonly<Record<string, string | undefined>>): Promise<void> {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    await (text === undefined ? fsp.rm(target, { force: true }) : fsp.writeFile(target, text));
  }
}

/** The place of a name, as the answers write it. */
async function place(site: Site): Promise<string> {
  const { file, line, column } = await requestAt(root, site);
  return siteOf(root, file, { start: { line, column }, end: { line, column } });
}

/** Where a name leads, with a `?` behind it if that is no more than likely. */
async function opened(index: ProjectIndex, site: Site): Promise<string> {
  const found = await goToDefinition(index, await requestAt(root, site));
  if (found.status !== "ok") return found.status;
  const { file, range } = found.definition;
  return `${siteOf(root, file, range)}${found.provenance?.confidence === "high" ? "" : "?"}`;
}

/** What a cold build says. One that updates, and one that reads all of it from the disk again, have to say the same. */
async function ask({ uses, declarations }: Asked) {
  const cold = await coldSnapshot(root);
  const answers = async (index: ProjectIndex) => {
    const probe = { uses: [], declarations: [...declarations], rename: true };
    const { references, renames, calls } = await probeAnswers(root, await snapshotOf(root, index), probe);
    const opens: string[] = [];
    for (const use of uses) opens.push(await opened(index, use));
    return { opens, references, renames, calls };
  };
  const expected = await answers(cold.index);
  for (const { name, build } of [...WARM_BUILDS.filter(({ name }) => name.endsWith("update")), REOPENED]) {
    expect(await answers(await build(root, { timings: {} })), name).toEqual(expected);
  }
  return expected;
}

/** The answers for a declaration of which everybody knows all uses. */
async function certain(sites: readonly Site[]) {
  const places = (await Promise.all(sites.map(place))).sort();
  return { list: { coverage: "complete", sites: places }, rename: { safe: true, sites: places } };
}

/** The answers for a declaration that a call can mean, although nobody knows for certain. */
async function doubted(sites: readonly Site[], call: Site) {
  const places = (await Promise.all(sites.map(place))).sort();
  const list = { coverage: "partial", sites: places, unaccountedOccurrence: await place(call) };
  return { list, rename: { safe: false, sites: places } };
}

const fills =
  (source: MarkedSource) =>
  (marker: string, nth = 1): Site =>
    source.site("Fill", marker, nth);

describe("a C# name that something nearer has as well", () => {
  it("renames no method that a call can mean behind a field, a property or a type of the name", async () => {
    const host = markedSource("Host.cs", [
      "partial class Host {",
      "  static int Fill(int by) => by; // outer",
      "  class Field { int Fill = 1; int Go() => Fill(1); int Read() => Fill; } // field",
      "  class Property { int Fill => 1; int Go() => Fill(1); int Read() => Fill; } // property",
      "  class Nested { class Fill { } int Go() => Fill(1); object Make() => new Fill(); } // type",
      "  class Low : Parent { new int Fill = 1; int Go() => Fill(1) + base.Fill(1); } // low",
      "}",
    ]);
    const value = markedSource("Value.cs", [
      "partial class Host {",
      "  class Value { System.Func<int, int> Fill = by => by; int Go() => Fill(1); } // function",
      "}",
    ]);
    const parent = markedSource("Parent.cs", ["class Parent { protected int Fill(int by) => by; } // parent"]);
    const decoy = markedSource("Decoy.cs", [
      "class Decoy { static int Fill(int by) => by; int Go() => Fill(1); } // own",
    ]);
    await write(Object.fromEntries([host, value, parent, decoy].map(({ name, text }) => [name, text])));
    const [inHost, inValue] = [fills(host), fills(value)];
    const [inParent, inDecoy] = [fills(parent), fills(decoy)];
    const [outer, above] = [inHost("// outer"), inParent("// parent")];
    // The calls that pass over something, with the method that each most likely runs.
    const behind = ["// field", "// property", "// type"].map((marker) => ({ call: inHost(marker, 2), runs: outer }));
    behind.push({ call: inHost("// low", 2), runs: above });
    // Each other declaration with its uses.
    const groups: [Site, ...Site[]][] = [
      [inHost("// field"), inHost("// field", 3)],
      [inHost("// property"), inHost("// property", 3)],
      [inHost("// type"), inHost("// type", 3)],
      [inHost("// low")],
      [inValue("// function"), inValue("// function", 2)],
      [inDecoy("// own"), inDecoy("// own", 2)],
    ];
    const answers = await ask({
      uses: behind.map(({ call }) => call),
      declarations: [outer, above, ...groups.map(([declaration]) => declaration)],
    });
    expect(answers.opens).toEqual(await Promise.all(behind.map(async ({ runs }) => `${await place(runs)}?`)));
    const lists = answers.references.map((list, at) => ({ list, rename: answers.renames[at] }));
    expect(lists).toEqual([
      await doubted([outer], inHost("// field", 2)),
      await doubted([above, inHost("// low", 3)], inHost("// low", 2)),
      ...(await Promise.all(groups.map(certain))),
    ]);
    expect(answers.calls).toEqual([
      "Decoy.cs:Go -> Decoy.cs:Fill @Decoy.cs:1:58",
      "Host.cs:Go -> Parent.cs:Fill @Host.cs:6:69",
      "Value.cs:Go -> Value.cs:Fill @Value.cs:2:68",
    ]);
  });

  it("finds a name behind an interface, and not for certain behind a base that nobody knows", async () => {
    const host = markedSource("Host.cs", [
      "using System;",
      "class Host {",
      "  static int Fill(int by) => by; // sure",
      "  class Low : IComparable { public int CompareTo(object it) => Fill(1); } // interface of .NET",
      "  static int Pour(int by) => by; // open",
      "  class Far : IPhone { int Go() => Pour(1); } // spelled like one",
      "}",
    ]);
    await write({ "App.csproj": UNREAD_IMPORT, [host.name]: host.text });
    const [fill, pour] = [host.site("Fill", "// sure"), host.site("Pour", "// open")];
    const [fillCall, pourCall] = [host.site("Fill", "// interface of"), host.site("Pour", "// spelled")];
    const [fillEdge, pourEdge] = ["CompareTo -> Host.cs:Fill @Host.cs:4:64", "Go -> Host.cs:Pour @Host.cs:6:36"];
    const [known, own] = [await certain([fill, fillCall]), await place(pour)];
    const asked = async () => {
      const { opens, references, renames, calls } = await ask({
        uses: [fillCall, pourCall],
        declarations: [fill, pour],
      });
      expect({ open: opens[0], list: references[0], rename: renames[0] }).toEqual({
        open: await place(fill),
        ...known,
      });
      return { open: opens[1], list: references[1], rename: renames[1], calls };
    };
    const doubt = { unaccountedOccurrence: await place(pourCall) };
    expect(await asked()).toEqual({
      open: `${own}?`,
      list: { coverage: "partial", sites: [own], ...doubt },
      rename: { safe: false, sites: [own] },
      calls: [`Host.cs:${fillEdge}`],
    });
    await write({ "Phone.cs": "interface IPhone { }\n" });
    expect(await asked()).toEqual({
      open: own,
      ...(await certain([pour, pourCall])),
      calls: [`Host.cs:${fillEdge}`, `Host.cs:${pourEdge}`],
    });
    await write({ "Phone.cs": "class IPhone { protected int Pour(int by) => by; }\n" });
    expect(await asked()).toEqual({
      open: "Phone.cs:1:30",
      ...(await certain([pour])),
      calls: [`Host.cs:${fillEdge}`, "Host.cs:Go -> Phone.cs:Pour @Host.cs:6:36"],
    });
  });

  it("does not decide a call for which another build has a nearer method", async () => {
    const host = markedSource("Host.cs", [
      "class Host {",
      "  static int Fill(int by) => by; // outer",
      "  class Low {",
      "#if FAR",
      "    int Fill(int by) => -by; // far",
      "#else",
      "    int Fill = 1;",
      "#endif",
      "    int Go() => Fill(1); // call",
      "  }",
      "}",
    ]);
    const [outer, call] = [host.site("Fill", "// outer"), host.site("Fill", "// call")];
    await write({ [host.name]: host.text });
    // Only the other build reads its own method, so no answer about that one is sure either.
    expect(await ask({ uses: [call, host.site("Fill", "// far")], declarations: [outer] })).toEqual({
      opens: [`${await place(outer)}?`, `${await place(host.site("Fill", "// far"))}?`],
      references: [(await doubted([outer], host.site("Fill", "// far"))).list],
      renames: [(await doubted([outer], call)).rename],
      calls: [],
    });
  });

  it("takes no name for that of an interface which the project gives to something else", async () => {
    const host = markedSource("Host.cs", [
      "using System;",
      "class Host {",
      "  static int Fill(int by) => by; // outer",
      "  class Low : IComparable { public int CompareTo(object it) => Fill(1); } // call",
      "}",
    ]);
    const root = markedSource("Root.cs", [
      "namespace Lib; public class Root { public int Fill(int by) => by; } // base",
    ]);
    await write(Object.fromEntries([host, root].map(({ name, text }) => [name, text])));
    const [outer, call] = [host.site("Fill", "// outer"), host.site("Fill", "// call")];
    const [asked, own] = [{ uses: [call], declarations: [outer] }, await place(outer)];
    const told = async () => {
      const { opens, references, renames, calls } = await ask(asked);
      return { open: opens[0], list: references[0], rename: renames[0], calls: calls.length };
    };
    const sure = { open: own, ...(await certain([outer, call])), calls: 1 };
    const open = { open: `${own}?`, ...(await doubted([outer], call)), calls: 0 };
    expect(await told()).toEqual(sure);
    const item = `<Using Include="Lib.Root" Alias="IComparable" />`;
    await write({ "App.csproj": `<Project><ItemGroup>${item}</ItemGroup></Project>\n` });
    expect(await told()).toEqual(open);
    // Nothing brings the namespace of this type, which is certain only if all of the project is read.
    await write({ "App.csproj": undefined, "Far.cs": "namespace Far; public class IComparable { }\n" });
    expect(await told()).toEqual(sure);
    await write({ "App.csproj": UNREAD_IMPORT });
    expect(await told()).toEqual(open);
    await write({ "Far.cs": undefined });
    expect(await told()).toEqual(sure);
  });

  it("leaves only the name of an alias open that some builds have", async () => {
    const item = `<Using Include="Kit.Tool" Alias="Short" Condition="'$(Mode)' == 'Other'" />`;
    const decoy = markedSource("Decoy.cs", [
      "namespace Decoy {",
      "  public class Vendor { public static int Run() => 1; } // vendor",
      "  public class Short { } // short",
      "  class Peer { int Go() => Vendor.Run(); Short Get() => null; } // peer",
      "}",
    ]);
    const user = markedSource("Use.cs", [
      "using Extras;",
      "class Use {",
      "  Vendor Far() => null; // of the package",
      "  Short Near() => null; // alias",
      "  int Go() => Decoy.Vendor.Run(); // qualified",
      "}",
    ]);
    await write({
      "App.csproj": `<Project><ItemGroup>${item}</ItemGroup></Project>\n`,
      "Kit.cs": "namespace Kit { public class Tool { } }\n",
      ...Object.fromEntries([decoy, user].map(({ name, text }) => [name, text])),
    });
    const [vendor, short] = [decoy.site("Vendor", "// vendor"), decoy.site("Short", "// short")];
    const [far, alias] = [user.site("Vendor", "// of the"), user.site("Short", "// alias")];
    const vendors = [vendor, decoy.site("Vendor", "// peer"), user.site("Vendor", "// qualified")];
    const shorts = await Promise.all([short, decoy.site("Short", "// peer")].map(place));
    const asked = { uses: [far, alias], declarations: [vendor, short] };
    const calls = ["Decoy.cs:Go -> Decoy.cs:Run @Decoy.cs:4:35", "Use.cs:Go -> Decoy.cs:Run @Use.cs:5:28"];
    const partial = async (sites: string[], doubt: Site) => ({
      list: { coverage: "partial", sites, unaccountedOccurrence: await place(doubt) },
      rename: { safe: false, sites },
    });
    const told = async () => {
      const { opens, references, renames, calls } = await ask(asked);
      return { opens, calls, lists: references.map((list, at) => ({ list, rename: renames[at] })) };
    };
    const opens = ["not_found", "not_found"];
    const known = await certain(vendors);
    expect(await told()).toEqual({ opens, calls, lists: [known, await partial(shorts, alias)] });
    // Any name can come from an import that nobody reads.
    await write({ "App.csproj": UNREAD_IMPORT });
    const open = [await partial(known.list.sites, far), await partial(shorts, alias)];
    expect(await told()).toEqual({ opens, calls, lists: open });
  });
});
