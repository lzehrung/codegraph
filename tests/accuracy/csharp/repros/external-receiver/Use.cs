class Measure
{
    int[]? values;
    public int Length => values?.Length ?? 0; // The access is System.Array.Length.
}
