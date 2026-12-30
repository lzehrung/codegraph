// One small program for each form of C# that holds or surrounds the name of a member, for the compiler to judge.
//
// Every program gets the same types with names of its own, so that an open question in one says nothing about the others.
// `Lid` has all members of `Box` and is the decoy: whoever only goes by the name of a member finds two of them.
// The compiler lists the kinds of its syntax, and `generate.mjs` fails for one that no program has and `WITHOUT` does not
// name.

const SHARED = `
public enum Color { Red, Blue }
public class Box : IDisposable {
    public static Box Empty = new Box(); public Box Inner { get; set; } public string Name; public Color Shade; public int Size { get; set; }
    public Box() { } public Box(int size) { Size = size; }
    public Box Next() => Inner; public int Fill(int size, int most = 1) => size + most; public Task<Box> Load() => Task.FromResult(this);
    public static Box Make(string name) => new Box(); public event Action<Box> Changed; public void Raise() => Changed?.Invoke(this);
    public void Dispose() { } public void Deconstruct(out int size, out string name) { size = Size; name = Name; }
}
public class Lid : IDisposable {
    public static Lid Empty = new Lid(); public Lid Inner { get; set; } public string Name; public Color Shade; public int Size { get; set; }
    public Lid() { } public Lid(int size) { Size = size; }
    public Lid Next() => Inner; public int Fill(int size, int most = 1) => size + most; public Task<Lid> Load() => Task.FromResult(this);
    public static Lid Make(string name) => new Lid(); public event Action<Lid> Changed; public void Raise() => Changed?.Invoke(this);
    public void Dispose() { } public void Deconstruct(out int size, out string name) { size = Size; name = Name; }
}
public class Shelf<T> {
    public T Item; public Shelf<T> Rest; public List<T> Items = new List<T>(); public static T First; public T Get(int at) => Item;
}
`;

const FORMS = {
  parameter: `class Use { int Go(Box box, Lid lid) => box.Size + lid.Size + box.Inner.Size + lid.Inner.Inner.Size; }`,
  "local variable": `class Use { int Go() { var box = new Box(); Box other = box, last = new Box(1); var size = box.Size; return size + other.Size + last.Size + new Lid(2).Size; } }`,
  field: `class Use { Box box; readonly Lid lid = new(); int Go() { box.Size = 1; this.box.Size += 2; box.Size++; return box.Size + lid.Size + this.lid.Size; } }`,
  "member named like its type": `class Use { public Box Box { get; set; } = Box.Empty; Lid Lid; int Go() => Box.Size + Box.Empty.Size + Lid.Size + Lid.Make("a").Size; }`,
  "this and base": `class Use : Box { int Go() => this.Size + base.Size + Size + Fill(1) + base.Fill(1) + this.Fill(1); }`,
  "result of a call": `class Use { int Go(Box box) => box.Next().Size + box.Next().Next().Inner.Size + Box.Make("a").Size + Lid.Make("a").Next().Size; }`,
  await: `class Use { async Task<int> Go(Box box, Lid lid) { var next = await box.Load(); return next.Size + (await lid.Load()).Size + (await box.Load().ConfigureAwait(false)).Size; } }`,
  element: `class Use { int Go(Box[] all, List<Lid> list, Dictionary<string, Box> map, Box[,] grid, Lid[][] rows) =>
    all[0].Size + list[0].Size + map["a"].Size + grid[0, 1].Size + rows[0][1].Size + all[^1].Size + all[1..][0].Size + rows[0][..1][0].Size; }`,
  "for each": `class Use { int Go(Box[] all, List<Lid> list, Dictionary<string, Box> map) { var sum = 0;
    foreach (var box in all) sum += box.Size; foreach (Lid lid in list) sum += lid.Size; foreach (var pair in map) sum += pair.Value.Size + pair.Key.Length;
    foreach (var (key, held) in map) sum += held.Size + key.Length; foreach (var each in list.Where(it => it.Size > 1)) sum += each.Size; return sum; } }`,
  "await for each": `class Use { async Task<int> Go(IAsyncEnumerable<Box> all) { await foreach (var box in all) return box.Size; return 0; }
    async IAsyncEnumerable<Lid> Each(Task<Lid> lid) { yield return await lid; } async Task<int> All() { var sum = 0; await foreach (var lid in Each(null)) sum += lid.Size; return sum; } }`,
  "function literal": `class Use { int Go(Box[] all, List<Lid> list) => all.First(it => it.Size > 1).Size + all.Where(it => it.Size > 1).Select(it => it.Inner).Sum(it => it.Size)
    + list.Find(it => it.Name == "a").Size + list.Select((it, at) => it.Size + at).Max() + all.OrderBy(it => it.Size).ThenBy(it => it.Name).Last().Size; }`,
  "function type": `class Use { int Go(Box box, Lid lid) { Func<Box, int> read = it => it.Size; Action<Lid> set = it => it.Size = 1; Func<Box, Lid, int> two = (one, other) => one.Size + other.Size;
    Predicate<Lid> isBig = it => it.Size > 1; Func<Box> make = () => new Box { Size = 1 }; set(lid); Func<Box, int> old = delegate (Box it) { return it.Size; }; Action none = delegate { }; none();
    return read(box) + two(box, lid) + make().Size + (isBig(lid) ? 1 : 0) + old.Invoke(box); } }`,
  query: `class Use { int Go(Box[] all, List<Lid> lids) { var some = from box in all where box.Size > 1 let next = box.Inner orderby next.Size, box.Name descending select next.Size;
    var both = from box in all join lid in lids on box.Name equals lid.Name into held from lid in held select new { box.Size, Lid = lid.Size };
    var groups = from Lid lid in lids group lid by lid.Name into named select named.First().Size; return some.Sum() + both.First().Size + both.First().Lid + groups.Max(); } }`,
  cast: `class Use { int Go(object any) => ((Box)any).Size + (any as Lid).Size + ((Box)any).Next().Size; }`,
  "type pattern": `class Use { int Go(object any) { if (any is Box box && box.Size > 1) return box.Size; if (any is not Lid lid) return 0; return lid.Size; } bool Is(object any) => any is Box or Lid || any is Box || any is int or Shelf<Lid> || any is Lid _; }`,
  "property pattern": `class Use { int Go(object any, Box own) { if (any is Box { Size: > 1, Inner.Size: 2, Inner: { Name: "a", Inner.Inner.Size: 3 } } box) return box.Size;
    if (own is { Size: 1 or 2 or (> 5 and not 7) }) return 1; return any is Lid { Size: var size, Shade: Color.Red } ? size : 0; } }`,
  "switch statement": `class Use { int Go(object any, Box own) { switch (any) { case Box box when box.Size > 1: return box.Size; case Lid { Size: 1 } lid: return lid.Size; case null: break; default: goto case null; }
    switch (own.Shade) { case Color.Red: goto default; case Color.Blue: return own.Inner.Size; default: return own.Size; } } }`,
  "switch expression": `class Use { int Go(object any) => any switch { Box { Size: var size } when size > 1 => size, Box box => box.Size, Lid lid => lid.Size, null => 0, _ => 1 }; }`,
  "positional pattern": `class Use { int Go(Box own, (Box One, Lid Other) both) { if (own is (var size, "a")) return size; if (own is Box(> 1, _) { Inner: null } box) return box.Size;
    return both switch { ({ Size: 1 }, { Size: 2 }) => both.One.Size, (var one, _) => one.Size }; } }`,
  "list pattern": `class Use { int Go(Box[] all, List<Lid> list) { if (all is [var first, .., { Size: 1 } last]) return first.Size + last.Size; if (list is [{ Size: 2 }]) return 1; return all is [_, .. var rest] ? rest[0].Size : 0; } }`,
  deconstruction: `class Use { int Go(Box own) { var (size, name) = own; (int one, var two) = own; (size, name) = own; var (box, lid) = (own, new Lid()); (own.Size, lid.Size) = (lid.Size, own.Size); (_, name) = own;
    return size + name.Length + one + two.Length + box.Size + lid.Size; } }`,
  tuple: `class Use { (Box First, int) Pair(Box box) => (box, 1); int Go(Box box, Lid lid) { (Box one, Lid other) both = (box, lid); var named = (Held: box, lid); var plain = (box, new Lid());
    return both.one.Size + both.other.Size + both.Item2.Size + named.Held.Size + named.lid.Size + plain.Item2.Size + plain.box.Size + Pair(box).First.Size + Pair(box).Item1.Size; } }`,
  "out argument": `class Use { bool Find(string name, out Box found) { found = new Box { Name = name }; return found.Size > 1; } int Go(Dictionary<string, Lid> map) {
    if (Find("a", out var box)) return box.Size; Find("b", out Box typed); Find("c", out _); Box old; Find("d", out old); return map.TryGetValue("a", out var held) ? held.Size : typed.Size + old.Size; } }`,
  "ref and in": `class Use { static int Set(ref Box box, in Lid lid, params Box[] more) { box.Size = lid.Size + more[0].Size; return 1; } int Go(Box[] all, Lid lid) {
    var box = all[0]; Set(ref box, in lid, box, all[1]); ref Box at = ref all[0]; at.Size = 1; ref readonly Box read = ref all[1]; return read.Size + At(all).Size; } static ref Box At(Box[] all) => ref all[0]; }`,
  "generic type": `class Use { int Go(Shelf<Box> boxes, Shelf<Lid> lids) => boxes.Item.Size + boxes.Get(0).Size + boxes.Rest.Item.Size + boxes.Items[0].Size + lids.Item.Size + lids.Rest.Get(1).Size + Shelf<Box>.First.Size + new Shelf<Lid>().Item.Size; }
class Boxes : Shelf<Box> { int Go() => Item.Size + this.Get(0).Size + Rest.Item.Size + First.Size; }`,
  "generic method": `class Use { static T Same<T>(T it) => it; static R Map<T, R>(T it, Func<T, R> how) => how(it); static T One<T>(IEnumerable<T> all) => all.First(); static T Pick<T>(bool isOne, T one, T other) => isOne ? one : other;
    int Go(Box box, List<Lid> lids) => Same(box).Size + Same<Lid>(null).Size + Map(box, it => it.Inner).Size + Map(box, it => it.Size) + One(lids).Size + Pick(true, box, box).Size; }`,
  constraint: `class Use { int Go<T>(T it) where T : Box, new() => it.Size + new T().Size + it.Next().Size; int All<T, U>(U all) where U : IEnumerable<T> where T : Lid => all.First().Size; void None<T>(T it) where T : class?, IDisposable => it.Dispose(); void Plain<T>() where T : notnull { } void Raw<T>() where T : unmanaged { } void Some<T>(T? it) where T : struct { } }
abstract class Up { public abstract void Put<T>(T it); } class Low : Up { public override void Put<T>(T it) where T : default { } }`,
  "question mark": `class Use { int? Go(Box box, Lid[] lids) { var next = box?.Next()?.Inner; return box?.Size + box?.Inner?.Size + box?.Next()?.Fill(1) + lids?[0]?.Size + box!.Size + next?.Size + next.Size + lids?[0].Inner.Size; } }`,
  "assignment behind a question mark": `class Use { int Go(Box box) { box?.Size = 1; box?.Inner?.Name = "a"; return box.Size; } }`,
  "question mark behind an operator": `class Use { async Task<Box> Go(Box box, Lid lid, object any) { var size = lid.Size + box?.Size; var isOne = lid.Size == box?.Size && lid.Inner?.Size > 1; var held = ((Lid)any)?.Inner ?? lid?.Inner; var it = (Box)any?.ToString().Clone(); if (!lid?.Name.Equals(box?.Name) ?? true) held = lid;
    var next = lid.Size * 2 + box?.Inner?.Next().Size - lid?.Fill(box?.Size ?? 1); return any is Box && box?.Size > 1 ? await box?.Load() : box ?? it?.Inner; } }`,
  "value or nothing": `struct Cell { public int Size; public Cell? Next() => null; } class Use { int Go(Cell? cell, int? count) => cell.Value.Size + (cell?.Size ?? 0) + (cell.HasValue ? cell.GetValueOrDefault().Size : 0) + count.Value + (cell?.Next()?.Size ?? 1); }`,
  choice: `class Use { int Go(bool isOne, Box one, Box other, Lid lid) { lid ??= new Lid(); other = isOne ? one : new Box { Size = 1 }; return (isOne ? one : other).Size + (one ?? other).Size + (one ??= other).Size + lid.Size + (isOne ? null : one).Size; } }`,
  static: `static class Tools { public static Box Held = new Box(); public const int Size = 1; public static int Fill(int size) => size; } class Use { int Go() => Box.Empty.Size + Tools.Held.Size + Tools.Size + Tools.Fill(Tools.Size) + (int)Color.Red; }`,
  alias: {
    usings: `using Crate = SPACE.Box; using Pair = (int Size, string Name); using Kit = SPACE;`,
    code: `class Use { int Go(Crate crate, Kit.Lid lid, Pair pair) => crate.Size + new Crate().Size + Crate.Empty.Size + lid.Size + Kit.Box.Empty.Size + pair.Size + Kit::Lid.Empty.Size + global::SPACE.Box.Empty.Size + SPACE.Lid.Make("a").Size; }`,
  },
  "using static": {
    usings: `using static SPACE.Box; using static SPACE.Color;`,
    code: `class Use { int Go() => Make("a").Size + Empty.Size + (Empty.Shade == Red ? 1 : 0); }`,
  },
  "object literal": `class Use { Box Go(Box own) { var box = new Box { Size = 1, Inner = { Size = 2, Name = "a" }, Name = "b" }; Box typed = new() { Size = 1, Inner = new() { Size = 2, Inner = new Box(1) { Size = 3 } } }; return new Box(own.Size) { Inner = typed, Size = box.Size }; } }`,
  "collection literal": `class Use { int Go(Box[] more, Lid lid) { var list = new List<Box> { new Box { Size = 1 }, new() { Size = 2 } }; var map = new Dictionary<string, Lid> { ["a"] = new() { Size = 1 }, ["b"] = lid }; var pairs = new Dictionary<string, Lid> { { "a", new() { Size = 1 } } };
    Box[] all = [new() { Size = 1 }, .. more, list[0]]; Lid[] lids = { new() { Size = 1 }, lid }; var some = new[] { new Lid { Size = 1 } }; var typed = new Box[] { new() { Size = 1 } }; List<Lid> held = [new() { Size = 2 }]; var grid = new Box[1, 2];
    return list[0].Size + map["a"].Size + pairs["a"].Size + all[0].Size + lids[0].Size + some[0].Size + typed[0].Size + held[0].Size + grid[0, 1].Size; } }`,
  "type from the place": `class Use { Box Made => new() { Size = 1 }; Lid lid = new() { Size = 2 }; Box Go(bool isOne) { Take(new() { Size = 3 }); Take(other: new() { Size = 4 }, box: new(1) { Name = "a" }); Box box = isOne ? new() { Size = 5 } : null; box = new() { Size = 6 }; lid = new(7) { Size = lid.Size }; return new() { Size = Take(box) }; }
    int Take(Box box, Lid other = null) => box.Size + other.Size; Func<Lid> Later() => () => new() { Size = 8 }; Box Default() { Box none = default; return none ?? default(Box); } }`,
  "this in a literal": `class Use : Box { object Go() => new { A = this, B = Size, Size }; Box With(Lid lid) => new Box { Inner = this, Size = lid.Size }; Box[] All() => new[] { this, base.Inner }; bool Is() => this is { Size: 1 } && Equals(this, Inner); (Box, int) Both() => (this, Size); }`,
  "type without a name": `class Use { int Go(Box box, Lid lid, Box[] all) { var it = new { box.Size, lid.Name, Held = box.Inner, lid }; var one = all.Select(each => new { each.Size, Big = each.Inner }).First(); var other = it with { Size = 1 };
    return it.Size + it.Held.Size + it.lid.Size + one.Size + one.Big.Size + it.Name.Length + other.Held.Size; } }`,
  record: `record Row(int Size, Box Inner); record struct Spot(int Size, Lid Lid); record Wide(int Size, int More) : Row(Size, new Box { Size = More }) { public int Sum => Size + More + Inner.Size; }
record Own(int Size) { public int Size { get; init; } = Size; public Own Again() => this with { Size = 2 }; } class Use { int Go(Row row, Spot spot) { var next = row with { Size = 1, Inner = new() { Size = 2 } }; var (size, inner) = row; spot.Size = 3;
    return next.Size + row.Inner.Size + size + inner.Size + spot.Size + spot.Lid.Size + new Row(Size: 1, Inner: null).Size + new Own(1).Again().Size; } }`,
  "named argument": `class Use { int Fill(int most, int size) => most - size; int Go(Box box) { new Box(size: 1); return box.Fill(size: 1, most: 2) + box.Fill(most: 1, size: 2) + box.Fill(1, most: 2) + Fill(size: 1, most: 2) + Fill(most: 1, 2) + this[at: 1]; } int this[int at] => at; }`,
  "many arguments": `class Use { int Sum(int first, params int[] more) => first + more.Length; int Sum(string first, params int[] more) => 1; int Join(params IEnumerable<int> all) => all.Count(); int Go(int[] some) => Sum(1) + Sum(1, 2, 3) + Sum("a", 1) + Sum(1, some) + Sum(first: 1) + Join(1, 2); }`,
  overloads: `class Pen { public int Draw() => 0; public int Draw(int size) => 1; public int Draw(int size, int most) => 2; public int Draw(string name) => 3; public int Draw(Box box) => 4; public int Draw(Lid lid) => 5; public int Draw(bool isIt) => 6; public int Draw(out Box found) { found = null; return 7; } public int Draw<T>(T one, T other, T last) => 8; public int Draw(Color shade) => 9; }
class Use { int Go(Pen pen, Box box, Lid lid) => pen.Draw() + pen.Draw(1) + pen.Draw(1, 2) + pen.Draw("a") + pen.Draw(box) + pen.Draw(lid) + pen.Draw(true) + pen.Draw(out var found) + pen.Draw(1, 2, 3) + pen.Draw<int>(1, 2, 3) + pen.Draw(Color.Red) + pen.Draw(box.Size) + pen.Draw(lid.Name) + pen.Draw(found.Inner) + pen.Draw(size: 1); }`,
  "overloads of numbers": `class Sum { public int Add(int one, int other) => 1; public double Add(double one, double other) => 1; public decimal Add(decimal one, decimal other) => 1; public void Put(object any) { } public void Put(long size) { } public void Put(string name) { } public void Put(char mark) { } }
class Use { void Go(Sum sum, short few, float part, Box box) { sum.Add(1, 2); sum.Add(1, 2.5); sum.Add(few, 1); sum.Add(part, 1); sum.Add(1m, 2); sum.Put(1L); sum.Put('a'); sum.Put("a"); sum.Put(box); sum.Put(1.5); sum.Put(null as string); } }`,
  "overloads of a base": `class Up { public virtual int Go(string name) => 1; public int Go(int size) => 2; public int Only(int size) => 3; } class Low : Up { public override int Go(string name) => 4; public int Go(object any) => 5; public int Go(long size) => 6; public new int Only(int size) => base.Only(size); }
class Use { int All(Low low, Up up) => low.Go("a") + low.Go(1) + up.Go("a") + up.Go(1) + low.Only(1) + up.Only(1) + ((Up)low).Go(1); }`,
  "overloads of functions": `class Use { int Run(Func<int> how) => how(); int Run(Func<Box, int> how) => how(null); int Run(Func<Box, Lid, int> how) => how(null, null); int Run(Action how) => 1; int Go() => Run(() => 1) + Run(it => it.Size) + Run((one, other) => one.Size + other.Size) + Run(() => { }) + Run(Read); int Read(Box box) => box.Size; }`,
  interface: `interface ISized { int Size { get; } int Measure(); int Twice() => Size * 2; } interface IWide : ISized { int Wide { get; } } class Crate : IWide { public int Size => 1; public int Wide => Size; public int Measure() => Wide; }
class Use { int Go(ISized sized, IWide wide, Crate crate) => sized.Size + wide.Size + wide.Wide + crate.Size + sized.Measure() + crate.Measure() + wide.Twice(); }`,
  "explicit interface": `interface ISized { int Size { get; } int Measure(int by); event Action Moved; int this[int at] { get; } } interface INamed { int Size { get; } } class Crate : ISized, INamed { int ISized.Size => 1; int INamed.Size => 2; int ISized.Measure(int by) => by; event Action ISized.Moved { add { } remove { } } int ISized.this[int at] => at;
    public int Size => 3; int Go() => ((ISized)this).Size + ((INamed)this).Size + Size + ((ISized)this).Measure(by: 1) + ((ISized)this)[0]; }`,
  "static interface": `interface IMade<T> where T : IMade<T> { static abstract T Create(int size); static virtual int Count => 1; int Size { get; } } class Coin : IMade<Coin> { public static Coin Create(int size) => new Coin(); public int Size => 1; }
class Use { static T Go<T>() where T : IMade<T> => T.Create(T.Count); int All() => Go<Coin>().Size + Coin.Create(1).Size; }`,
  "abstract and new": `abstract class Up { public abstract int Size { get; } public virtual Box Held => null; protected abstract int Measure(); public int All() => Size + Measure() + Held.Size; } class Low : Up { public override int Size => 1; public new Lid Held => null; protected override int Measure() => base.Held.Size + Held.Size; public sealed override string ToString() => "a"; }
class Use { int Go(Up up, Low low) => up.Size + low.Size + up.Held.Size + low.Held.Size + low.All(); }`,
  indexer: `class Grid { public Box this[int at] { get => null; set { value.Size = at; } } public Lid this[string at, int row = 1] => null; int Go() => this[0].Size + this["a"].Size; } class Use { int Go(Grid grid) { grid[1] = new() { Size = 1 }; grid[1].Size = 2; return grid[1].Size + grid["a", row: 2].Size + new Grid { [0] = new() { Size = 3 } }[0].Size; } }`,
  operator: `struct Money { public int Size; public static Money operator +(Money one, Money other) => new() { Size = one.Size + other.Size }; public static Money operator -(Money it) => it; public static bool operator ==(Money one, Money other) => one.Size == other.Size; public static bool operator !=(Money one, Money other) => !(one == other);
    public static Money operator ++(Money it) => it; public static bool operator true(Money it) => it.Size > 1; public static bool operator false(Money it) => it.Size < 1; public override bool Equals(object any) => any is Money money && money.Size == Size; public override int GetHashCode() => Size; }
class Use { int Go(Money one, Money other) { one += other; one++; if (one) return 1; return (one + other).Size + (-one).Size; } }`,
  arithmetic: `class Use { int Go(Box box, Lid lid) { box.Size /= 2; box.Size %= 3; box.Size *= lid.Size; box.Size &= 1; box.Size |= lid.Size; box.Size ^= 2; box.Size <<= 1; box.Size >>= lid.Size; box.Size >>>= 1; ++box.Size; --lid.Size;
    if (box.Size <= lid.Size || !(box.Size >= 2)) return +box.Size; else if (box.Size < 1) return ~lid.Size; else return box.Size / 2 % lid.Size >> 1 ^ box.Size >>> 1; } static int Any(__arglist) => 1; int Many(Box box) => Any(__arglist(box.Size, 1)); }`,
  conversion: `class Coin { public int Size; public static implicit operator Coin(int size) => new Coin { Size = size }; public static explicit operator Box(Coin coin) => new Box { Size = coin.Size }; } class Use { int Go(Coin coin) { Coin made = 1; made = 2; Take(3); return made.Size + ((Box)coin).Size + ((Coin)4).Size; } void Take(Coin coin) { } }`,
  "extension method": `static class More { public static int Measure(this Box box, int by = 1) => box.Size * by; public static int Measure(this Lid lid) => lid.Size; public static T One<T>(this IEnumerable<T> all) => all.First(); public static T Same<T>(this T it) where T : class => it; public static string Say(this string text) => text; public static int Say(this int size) => size; }
class Use { int Go(Box box, Lid lid, Lid[] lids, string name) => box.Measure() + box.Measure(2) + lid.Measure() + More.Measure(box) + lids.One().Size + box.Same().Size + name.Say().Length + 1.Say() + box?.Measure() ?? 1; }`,
  "extension against member": `class Own { public int Measure() => 1; public int Take(object any) => 2; } static class More { public static int Measure(this Own own) => 3; public static int Measure(this Own own, int by) => 4; public static int Take(this Own own, string name) => 5; } class Use { int Go(Own own) => own.Measure() + own.Measure(1) + own.Take("a") + More.Measure(own); }`,
  "extension block": `static class More { extension(Box box) { public int Double => box.Size * 2; public int Grow(int by) => box.Size + by; } extension(Lid) { public static Lid Small() => new Lid { Size = 1 }; } }
/// <summary><see cref="More.extension(Box).Grow(int)"/></summary>
class Use { int Go(Box box) => box.Double + box.Grow(1) + Lid.Small().Size; }`,
  "extension block with type parameters": `static class More { extension<T>(IEnumerable<T> all) { public T Second() => all.First(); public bool IsNone => !all.Any(); } public static int Measure(this Box box) => box.Size; }
class Use { int Go(List<Box> boxes, Box box) => boxes.Second().Size + (boxes.IsNone ? 1 : 2) + box.Measure(); }`,
  event: `class Use { event EventHandler<Box> Moved; event Action Plain { add { Moved += (from, it) => value(); } remove { } } void Go(Box box) { box.Changed += OnChanged; box.Changed -= OnChanged; box.Changed += it => it.Size = 1; Moved += (from, it) => it.Raise(); Moved?.Invoke(this, box); Plain += () => { }; box.Raise(); } void OnChanged(Box it) { it.Size = 1; } }`,
  "method as a value": `class Use { static int Measure(Box box) => box.Size; void Show(Lid lid) { lid.Size = 1; } int Go(Box own, Box[] all, List<Lid> lids) { Func<int, int, int> fill = own.Fill; Func<Box> next = own.Next; lids.ForEach(Show); Action<Lid> show = this.Show; show(lids[0]); return all.Select(Measure).Sum() + all.Sum(Measure) + fill(1, 2) + next().Size; } }`,
  "names and types as values": `class Use : Box { string Go(Box box) => nameof(Box.Size) + nameof(box.Inner.Size) + nameof(Size) + nameof(Go) + nameof(box) + nameof(Shelf<int>.Item) + typeof(Box).FullName + typeof(Shelf<>).FullName + typeof(Shelf<Lid>).FullName + sizeof(Color) + default(Lid)?.Size; }`,
  attribute: `[AttributeUsage(AttributeTargets.All, AllowMultiple = true)] class MarkAttribute : Attribute { public int Size { get; set; } public string Name; public MarkAttribute(int most = 1) { } } [Mark(2, Size = 1), Mark(most: 3, Name = nameof(Use<>))] class Use<[Mark] T> { [field: Mark(Size = 2)] int Held { get; [Mark] set; } [return: Mark(Size = 3)] [MarkAttribute] int Go([Mark(Size = 4)] int size) => size; [Mark] enum Mode { [Mark(5)] On } }`,
  "local function": `class Use { int Go(Box box) { int Read(Lid lid, int by = 1) => lid.Size + by + box.Size; static T Same<T>(T it) where T : Box => it; var sum = Read(new Lid(), by: 2) + Same(box).Size; Box Made() { return new() { Size = 1 }; } async Task<Lid> Later() => await new Lid().Load(); return sum + Made().Size + Later().Result.Size; } }`,
  loops: `class Use { int Go(Box box, Lid[] lids) { for (var it = box; it != null; it = it.Inner) box.Size += it.Size; for (int at = 0, most = lids.Length; at < most; at++) box.Size += lids[at].Size; var one = box; while (one.Inner is { } next) { one = next; if (one.Size == 1) continue; if (next.Size == 2) break; }
    do { one = one.Next(); } while (one.Size > 1); again: if (one.Size < 0) goto again; ; return one.Size; } }`,
  resources: `class Use { int Go(Box own) { using var box = new Box(); using (var lid = new Lid()) { lid.Size = box.Size; } using (own) { own.Size = 1; } using (Lid one = new(), two = new()) one.Size = two.Size; lock (own) { own.Size = 2; } checked { own.Size++; } unchecked { own.Size--; } return checked(own.Size + 1) + unchecked(box.Size); }
    async Task Later(IAsyncDisposable held) { await using var one = held; await using (held) { } } }`,
  mistakes: `class BoxException : Exception { public Box Held; public int Code; public BoxException(Box held) : base("a") { Held = held; } } class Use { int Go(Box box) { try { throw new BoxException(box) { Code = 1 }; } catch (BoxException mistake) when (mistake.Held.Size > 1) { return mistake.Held.Size + mistake.Code; } catch (ArgumentException) { throw; } catch { return 1; } finally { box.Size = 1; } }
    Box Need(Box box) => box ?? throw new BoxException(new Box { Size = 1 }); }`,
  pointers: `unsafe struct Cell { public int Size; public Cell* Next; public fixed int Marks[3]; } unsafe class Use { int[] all = new int[3]; delegate*<int, int> twice = &Twice; delegate* unmanaged[Cdecl]<Cell*, void> far; static int Twice(int size) => size * 2; int Go(Cell* cell) { fixed (int* first = &all[0]) { *first = cell->Size; }
    Span<int> some = stackalloc int[3]; Span<int> made = stackalloc[] { 1, 2 }; int* raw = stackalloc int[] { 1 }; far(cell); unsafe { cell->Next->Size = some.Length; } return cell->Size + (*cell).Size + cell->Next->Size + twice(1) + made[0] + raw[0] + cell[1].Size + cell->Marks[0] + sizeof(Cell); } }`,
  text: `class Use { string Go(Box box, Lid lid) => $"{box.Size,5:N2} {lid.Name} {(box is { Size: 1 } ? box.Size : 0)} {{Size}}" + @"Size" + """Size "Name" """ + $"""{lid.Size}""" + $@"{box.Inner.Size:N}" + "Size"u8.Length + 's'; }`,
  "partial type": `partial class Part { public int Size; partial void On(Box box); public partial int Read(int by); public partial int Wide { get; } public partial event Action Moved; } partial class Part { partial void On(Box box) { box.Size = Size; } public partial int Read(int by) => by + Size; public partial int Wide => Size; public partial event Action Moved { add { } remove { } } int Go() { On(new Box()); return Read(by: 1) + Wide; } }
class Use { int Go(Part part) => part.Size + part.Read(1) + part.Wide; }`,
  "parameters of a type": `class Crate(Box box, int size) { public int Sum => box.Size + size; public int Own = size; public int Inner => box.Inner.Size; } class Wide(int size) : Box(size) { public int Twice() => size * 2 + Size; } struct Spot(int size) { public int Size = size; } class Use { int Go() => new Crate(box: null, size: 1).Sum + new Wide(1).Size + new Wide(size: 1).Twice() + new Spot(1).Size; }`,
  constructor: `class Wide : Box { public int More; static Wide() { Count = 1; } static int Count; public Wide(int size, int more) : base(size: size) { More = more + Count; } public Wide(string name) : this(size: 1, more: name.Length) { } public Wide() : this(new Lid { Size = 1 }.Size, 2) { } ~Wide() { More = 0; } } class Use { int Go() => new Wide().More + new Wide("a").Size + new Wide(1, more: 2).More; }`,
  "nested type": `class Outer { public class Kid { public int Size; public Kid Next; int Go(Outer outer) => outer.own + Shared; } public enum Mode { On, Off } int own; static int Shared; public Kid Child; public Mode State = Mode.On; } class Low : Outer { Kid kid; int Go() => kid.Size + Child.Next.Size + (State == Mode.Off ? 1 : 0); }
class Use { int Go(Outer.Kid kid, Low.Kid same) => kid.Size + same.Next.Size + new Outer().Child.Size + (int)Outer.Mode.On; }`,
  "enum values": `[Flags] enum Side { None, Left = 1, Right = Left << 1, Both = Left | Right } class Use { int Go(Side side, Box box) { if (side == Side.Left || side.HasFlag(Side.Right) || (side & Side.Both) != 0) return 1; box.Shade = Color.Blue; return side switch { Side.None => 0, _ => Enum.Parse<Color>("Red") == Color.Red ? 1 : (int)Side.Left }; } }`,
  delegate: `delegate int Pick(Box box, int size); delegate T Maker<T>(int size) where T : Box; class Use { Pick own = (it, by) => it.Size + by; int Go(Box box, Maker<Box> make) { Pick pick = delegate (Box it, int by) { return it.Size; }; pick += own; return pick(box, 1) + pick.Invoke(box, size: 2) + own(box: box, size: 3) + make(1).Size + make(size: 2).Size; } }`,
  "own collection": `class Boxes : List<Box> { int Go() => this[0].Size + this.First().Size; } class Bag { public Walk GetEnumerator() => new(); public struct Walk { public Lid Current => null; public bool MoveNext() => false; } } class Lids : IEnumerable<Lid> { public IEnumerator<Lid> GetEnumerator() { yield return new Lid { Size = 1 }; yield break; } System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() => GetEnumerator(); public void Add(Lid lid) { } }
class Use { int Go() { var sum = 0; foreach (var box in new Boxes()) sum += box.Size; foreach (var lid in new Bag()) sum += lid.Size; foreach (var lid in new Lids { new() { Size = 2 } }) sum += lid.Size; return sum + new Lids().First().Size; } }`,
  "function of the project for lists": `static class More { public static T Pick<T>(this IEnumerable<T> all, Func<T, bool> how) => all.First(how); public static IEnumerable<R> Turn<T, R>(this IEnumerable<T> all, Func<T, R> how) => all.Select(how); public static T Add<T>(this List<T> all, T one, int at) => one; public static void ForEach<T>(this IEnumerable<T> all, Action<T> how) { } }
class Use { int Go(Box[] all, List<Lid> lids, IReadOnlyList<Box> some, Dictionary<string, Lid> map) { lids.ForEach(it => it.Size = 1); some.ForEach(it => it.Size = 1); lids.Add(new Lid()); return all.Pick(it => it.Size > 1).Size + lids.Pick(it => it.Size > 1).Size + some.Turn(it => it.Inner).Pick(it => true).Size + lids.Turn(it => it.Size).Sum() + lids.Add(null, 1).Size + map.Pick(it => it.Value.Size > 1).Value.Size; } }`,
  "function that hands on": `class Use { static T Run<T>(Func<T> how) => how(); static async Task<T> Try<T>(Func<Task<T>> how, int most = 1) => await how(); static R With<T, R>(T it, Func<T, R> how, R other = default) => how(it); static T Both<T>(T one, Func<T> other) => one;
    async Task<int> Go(Box box, Lid lid) => Run(() => box).Size + (await Try(() => lid.Load())).Size + (await Try(async () => await box.Load(), most: 2)).Size + With(it: lid, how: it => it.Inner).Size + With(box, it => it.Size) + Both(lid, () => lid.Inner).Size + Run(() => { return box; }).Size; }`,
  "more of LINQ": `class Use { int Go(Box[] all, List<Lid> lids) { var named = all.GroupBy(it => it.Name).Select(each => each.Key.Length + each.First().Size); var map = all.ToDictionary(it => it.Name, it => it.Inner); var sum = lids.Aggregate(0, (so, it) => so + it.Size); var first = all.FirstOrDefault(it => it.Shade == Color.Red);
    return named.Sum() + map["a"].Size + sum + first.Size + lids.SelectMany(it => new[] { it, it.Inner }).Count(it => it.Size > 1) + all.Zip(lids, (one, other) => one.Size + other.Size).Max() + (all.Any(it => it.Size > 1) && lids.All(it => it.Size > 2) ? 1 : 0) + lids.ToArray()[0].Size + all.Join(lids, it => it.Name, it => it.Name, (one, other) => other.Size).Min(); } }`,
  "property with its field": `class Use { public int Size { get => field; set => field = value + 1; } public Box Held { get; private init; } public required Lid Lid { get; set; } Box kept; public Box Kept { get { return kept; } set { kept = value; value.Size = 1; } } int Go() => Size + Held.Size + Lid.Size + Kept.Size + kept.Size; static Use Made() => new Use { Lid = new() { Size = 1 }, Held = null, Size = 2 }; }`,
  "values on the stack": `ref struct Part { public ref int Size; public Span<int> Marks; } class Use { static int Go(scoped Span<int> marks, scoped ref int by) { scoped Span<int> own = marks; var part = new Part { Marks = marks }; return own[0] + part.Marks.Length + by; } static void Any<T>(T it) where T : allows ref struct { } }
class Raw { static int Go(int size) { var held = __makeref(size); return __refvalue(held, int) + __reftype(held).FullName.Length; } }`,
  "unread text": {
    top: `#define BIG
#undef SMALL
#pragma warning disable CS0168
#nullable enable annotations
#pragma checksum "a.cs" "{406ea660-64cf-4c82-b6f0-42d48172a799}" "00"`,
    code: `class Use {
#region Parts of Size
#if BIG
    int Go(Box box) => box.Size;
#elif SMALL
    int Go(Lid lid) => lid.Size;
#error Size
#load "Size.cs"
#r "Size.dll"
#else
    int Go(Lid lid) => lid.Fill(size: 1);
#endif
#endregion
#warning Size
#line 200 "other.cs"
    int All(Lid lid) => lid.Size;
#line (1, 1) - (5, 60) 10 "third.cs"
    int Same(Lid lid) => lid.Inner.Size;
#line default
}`,
  },
  documentation: `/// <summary>A <see cref="Box.Size"/> of <see cref="Shelf{T}.Get(int)"/>, <see cref="Lid"/>, <see cref="SPACE.Box.Fill(int, int)"/> and <see langword="null"/> for a <see cref="string"/>.</summary>
/// <remarks xml:lang="en"><![CDATA[Size]]> <para/> <!-- Size --> <?go Size?></remarks>
/// <typeparam name="T">A <typeparamref name="T"/>.</typeparam>
/// <param name="size">How much.</param>
class Use<T>(int size) {
    /// <inheritdoc cref="Go(Box, int)"/>
    /// <exception cref="ArgumentException">If <paramref name="most"/> is less than <see cref="Kept"/>.</exception>
    int Go(Lid lid, int most) => lid.Size + most + size;
    /// <param name="box">One.</param>
    /// <seealso cref="this[int]"/> <seealso cref="operator +(Use{T}, int)"/> <seealso cref="implicit operator int(Use{T})"/> <seealso cref="Mode.On"/>
    int Go(Box box, int most) => box.Size + most;
    /// <value>See <see cref="Box.Box(int)"/> and <see cref="Box.Empty"/>.</value>
    int Kept => 1;
    int this[int at] => at;
    public static Use<T> operator +(Use<T> one, int by) => one;
    public static implicit operator int(Use<T> it) => 1;
    enum Mode {
        /// <summary>Not <see cref="Off"/>.</summary>
        On, Off,
    }
}`,
  "types of one name": `class Pack { public int Size; } class Pack<T> { public T Item; public int Size; } class Pack<T, U> { public U Item; } file class Kept { public int Size; } class Use { int Go(Pack pack, Pack<Box> one, Pack<Box, Lid> two) => pack.Size + one.Size + one.Item.Size + two.Item.Size + new Kept().Size; }`,
  "top-level statements": {
    start: `var box = new SPACE.Box { Size = 1 }; int Read(SPACE.Lid lid) => lid.Size + box.Size; if (args.Length > 1) box.Size = args[0].Length; await new SPACE.Lid().Load(); return Read(new SPACE.Lid(size: 1));`,
    code: "",
  },
  "blocks of namespaces": {
    code: `class Use { int Go(Deep.Down.Far far, Deep.Near near) => far.Size + near.Size + Deep.Down.Far.Held.Size; }`,
    end: `namespace SPACE.Deep { public class Near { public int Size; Down.Far far; int Go() => far.Size; } namespace Down { using Crate = SPACE.Lid; public class Far { public int Size; public static Crate Held; Near near; int Go() => near.Size + Held.Size; } } }`,
  },
};

/** Kinds of the compiler's syntax without a program, by the reason. */
export const WITHOUT = {
  "is no node": ["PreprocessingMessageTrivia"],
  "stands in no source that compiles": [
    "BadDirectiveTrivia",
    "IncompleteMember",
    "SkippedTokensTrivia",
    "UnknownAccessorDeclaration",
  ],
  "belongs to a program of one file": ["IgnoredDirectiveTrivia", "ShebangDirectiveTrivia"],
  "needs a second assembly": ["ExternAliasDirective"],
  "is in no released version of the language": ["UnionDeclaration", "UnsafeExpression", "WithElement"],
};

/** What the platform or the language declares. Every other name that starts with a capital belongs to its program. */
const PLATFORM = new Set(
  `Action Add Aggregate All AllowMultiple Any ArgumentException Attribute AttributeTargets AttributeUsage CDATA CS0168 Cdecl Clone
  ConfigureAwait Count Current Deconstruct Dictionary Dispose Enum Equals EventHandler Exception Find First FirstOrDefault Flags
  ForEach FromResult FullName Func GetEnumerator GetHashCode GetValueOrDefault GroupBy HasFlag HasValue IAsyncDisposable
  Generic IAsyncEnumerable IDisposable IEnumerable IEnumerator IReadOnlyList Invoke Item1 Item2 Join Key Last Length Linq List Max Min MoveNext
  OrderBy Parse Predicate Result Select SelectMany Span Sum System Collections Task Tasks ThenBy Threading ToArray ToDictionary
  ToString TryGetValue Value Where Zip`.split(/\s+/),
);

/** The program of each form as one file of a project. Every other one has its namespace for the whole file. */
export function formSources() {
  const usings = ["System", "System.Collections.Generic", "System.Linq", "System.Threading.Tasks"];
  return Object.entries(FORMS).map(([id, form], at) => {
    const parts = typeof form === "string" ? { code: form } : form;
    const own = (word) => {
      if (word === "SPACE") return `Forms.F${at}`;
      if (PLATFORM.has(word)) return word;
      // `[Mark]` finds the class `MarkAttribute`.
      const [, name, suffix = ""] = /^(\w+?)(Attribute)?$/.exec(word);
      return `${name}${at}${suffix}`;
    };
    const isBlock = at % 2 || parts.start || parts.end;
    const inside = [parts.usings, SHARED.trim(), parts.code].filter(Boolean).join("\n");
    const space = isBlock ? `namespace SPACE {\n${inside}\n}` : `namespace SPACE;\n${inside}`;
    const lines = [parts.top, ...usings.map((name) => `using ${name};`), parts.start, space, parts.end];
    const text = `${lines.filter(Boolean).join("\n")}\n`.replace(/(?<![\w@])[A-Z]\w*/g, own);
    return { file: `${String(at).padStart(2, "0")}-${id.replaceAll(" ", "-")}.cs`, text };
  });
}

/** Fails if a program does not compile, or the compiler has a kind of syntax that neither a program nor `WITHOUT` has. */
export function requireEveryForm(all, { kinds: used, diagnostics: [problem] }) {
  if (problem) throw new Error(`${problem.file} in forms.mjs: ${problem.id} ${problem.message} at ${problem.at}`);
  const known = new Set([...used, ...Object.values(WITHOUT).flat()]);
  const missing = all.filter((kind) => !known.has(kind));
  if (missing.length) throw new Error(`No program in forms.mjs has ${missing.join(", ")}.`);
  const needless = Object.values(WITHOUT)
    .flat()
    .filter((kind) => used.includes(kind) || !all.includes(kind));
  if (needless.length)
    throw new Error(
      `WITHOUT in forms.mjs names ${needless.join(", ")}, which a program has or the compiler does not know.`,
    );
}
