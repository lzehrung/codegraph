class Choice
{
#if DEBUG
    static int /*why:other-symbol-set*/Pick() => 1;
#else
    static int /*def:release*/Pick() => 2;
#endif
    int Read()
    {
        /*why:outside*/List<int> list = [/*use:release*/Pick()];
        return list[0];
    }
}

partial class Generated
{
    // A generated implementation is not present. The call still has a declaration.
    internal static partial int /*def:generated*/Fill();
    int Read() => /*use:generated*/Fill();
    Missing.Dependency.Widget? /*def:widget*/widget;
    int Load() => widget!./*unknown*/Load();
}
