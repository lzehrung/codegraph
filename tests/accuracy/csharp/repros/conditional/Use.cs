class Use
{
#if NET8_0_OR_GREATER
    const string Value = "modern";
#else
    const string Value = "legacy";
#endif
    string Read() => Value; // net10.0 uses the first declaration.
}
