partial class Box<T>
{
    private partial T Read(T value);
    public T Run(T value) => Read(value);
}
