using static Helpers;
static class Helpers { public static int Mix(int value) => value; }
class Use
{
    public int Mix(int first, int second) => first + second;
    int Both() => Mix(1, 2) + Helpers.Mix(1);
    // Renaming either overload must not retarget or omit the other's call.
    static string Letter(int? mode) => "nullable";
    static string Letter(int mode) => "non-nullable";
    string Pick() => Letter((int?)1);
}
