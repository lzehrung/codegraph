class Use
{
    int Count => 7;
    static int Input(int value) => value;
    static int Read() => Input(1);
    static int Other()
    {
        int result = Input(1);
        var count = 2;
        return result + count;
    }
    // Use -> Count creates a member with the enclosing type's name.
    // Input -> count captures the call in Other before its local declaration.
}
