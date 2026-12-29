namespace /*def:shop*/Shop./*def:models*/Models;

public interface IRead { int /*def:contract*/Read(); }
public class Base : IRead
{
    public virtual int /*def:base*/Read() => 1;
    public int /*def:hiddenBase*/Count => 2;
}

public partial class /*def:repoA*/Repository : Base
{
    public /*def:ctor*/Repository(int /*def:start*/start) { Seed = /*use:start*/start; }
    public int /*def:seed*/Seed { get; }
    public override int /*def:derived*/Read() => /*use:combineA,combineB*/Combine(/*use:seed*/Seed);
    private partial int /*def:combineA*/Combine(int value);
    public new int /*def:hidden*/Count => base./*use:hiddenBase*/Count + 1;
    public int /*def:number*/Choose(int value) => value;
    public int /*def:text*/Choose(string value) => value.Length;
}

class Explicit : IRead
{
    int IRead./*def:explicit*/Read() => 3;
    public int Dispatch() => ((IRead)this)./*use:contract*/Read();
}
