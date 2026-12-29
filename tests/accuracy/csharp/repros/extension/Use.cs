using Prices;
class Use
{
    static int Read<T>(T value) => 2;
    int Total(int[]? items) => items?.Read() ?? 0; // The extension, not Use.Read.
}
