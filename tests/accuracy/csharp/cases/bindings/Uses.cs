using Shop.Models;

class /*def:mark*/MarkAttribute : System.Attribute
{
    public MarkAttribute() { }
    public int /*def:rank*/Rank { get; set; }
}

[/*alt:mark*/Mark(/*use:rank*/Rank = 3)]
class ShortAttributeUse { }

[/*alt:mark*/MarkAttribute(/*use:rank*/Rank = 4)]
class LongAttributeUse { }

record /*def:item*/Item(int /*def:amount*/Amount);
class /*def:primary*/Primary(int /*def:primaryParam*/seed)
{
    readonly int original = /*use:primaryParam*/seed;
    int Read() => /*use:primaryParam*/seed + original;
}

class Use
{
    public int Read(dynamic dynamicValue)
    {
        Repository first = /*alt:ctor*/new(/*use:start*/start: 2);
        /*use:repoA,repoB*/var second = new /*alt:ctor*/Repository(/*use:start*/start: first./*use:derived*/Read());
        IRead abstraction = second;
        var part = new /*use:item*/Item(/*use:amount*/Amount: second./*use:ext*/Save());
        var changed = part with { /*use:amount*/Amount = 8 };
        (int /*def:quantity*/Quantity, int Weight) tuple = (7, 9);
        var get = tuple./*use:quantity*/Quantity + changed./*use:amount*/Amount + abstraction./*use:contract*/Read();
        _ = nameof(changed./*use:amount*/Amount);
        _ = dynamicValue./*why:dynamic*/Read();
        return get + second./*use:hidden*/Count;
    }
}
