using Lib;

namespace Other;

public static class Extensions
{
    public static int Save(this Repo value) => -1; // @def decoySave=Save
}

public class OtherRepo
{
    public static int Flush() => -2; // @def decoyFlush=Flush
    int Control() => Flush(); // @goto decoyFlush @ref decoyFlush @not-ref flush
}
