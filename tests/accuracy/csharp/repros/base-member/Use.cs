class Base { public int Count => 1; }
class Child : Base
{
    public new int Count => 2;
    int Read() => base./* still the base receiver */Count; // Base.Count, not Child.Count.
}
