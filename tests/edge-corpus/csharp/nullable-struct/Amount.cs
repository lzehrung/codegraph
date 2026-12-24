namespace Demo;

public struct Amount
{
    public int Value; // @def amountValue=Value @coverage amountValue partial
    public bool HasValue; // @def amountHasValue=HasValue @coverage amountHasValue partial
    public int Count() => Value; // @def amountCount=Count
}

public class Box
{
    public int Value; // @def boxValue=Value
    public int Count() => Value; // @def boxCount=Count
}
