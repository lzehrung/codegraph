class Box
{
    public Box() { }
    public Box(int value) { }
    static Box Make() => new Box(1); // The use chooses the second constructor.
    // Query either constructor declaration: it is not the owning type.
}
