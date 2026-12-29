partial class Box<T>
{
    private partial T Read(T value) => value;
    // Read co-refers to both declarations; T comes from the same generic type.
}
