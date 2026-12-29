namespace Core;

public class ScopeMix
{
    public static int Mix(int value) => value;
    public int Mix(int first, int second) => first + second;
    // Rename the static overload. The other call must not get the new spelling.
}
