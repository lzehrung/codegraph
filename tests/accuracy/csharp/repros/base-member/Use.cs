class Base { public int Count => 1; }
class Child : Base
{
    public new int Count => 2;
    int Read() => base.Count; // Base.Count, not Child.Count.
}
