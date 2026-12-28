record Quote(
    int Fee);

class Use
{
    public int Read() => new Quote(7).Fee;
    // The engine offers Quote -> Fee, but a member cannot have the enclosing type's name.
}
