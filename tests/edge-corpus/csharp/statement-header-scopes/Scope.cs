using System;

class HeaderResource : IDisposable {
    public int[] Items() => new[] { 1 };
    public void Dispose() {}
}

class Scope {
    private HeaderResource value = new HeaderResource(); // @def field=value
    private static HeaderResource Open() => new HeaderResource();
    private static void Keep(object item) {}

    unsafe void Run(int[] items) {
        // Putting the header names in the whole method loses this earlier field use too.
        Keep(value); // @goto field @ref field
        using (var value = Open()) { // @def resource=value @coverage resource complete
            using (var inner = Open()) {
                Keep(value); // @goto resource @ref resource @not-ref field @rename resource safe
            }
        }
        Keep(value); // @goto field @ref field @not-ref resource
        using (var value = Open()) // @def next=value @coverage next complete
            Keep(value); // @goto next @ref next @not-ref resource @rename next safe
        Keep(value); // @goto field @ref field @not-ref next

        fixed (int* value = items) { // @def pinned=value @coverage pinned complete
            Keep(*value); // @goto pinned @ref pinned @not-ref field @rename pinned safe
        }
        Keep(value); // @goto field @ref field @not-ref pinned
        lock (value) { // @goto field @ref field
            Keep(value); // @goto field @ref field
        }
        for (var value = 0; ; ) { // @def loop=value @coverage loop complete
            Keep(value); // @goto loop @ref loop @not-ref field @rename loop safe
            break;
        }
        foreach (var value in // @def iteration=value @coverage iteration complete
                 value.Items()) { // @goto field @ref field @not-ref iteration
            Keep(value); // @goto iteration @ref iteration @not-ref field @rename iteration safe
        }
        try {
            Keep(value); // @goto field @ref field @not-ref loop
        } catch (Exception value) when ( // @def caught=value @coverage caught complete
            value is ArgumentException) { // @goto caught @ref caught @not-ref field @rename caught safe
            Keep(value); // @goto caught @ref caught @rename caught safe
        }
        Keep(value); // @goto field @ref field @not-ref caught @not-ref iteration
    }

    void Declaration() {
        // A using declaration is not the parenthesized statement; scoping it loses this read.
        using var value = Open(); // @def declaration=value @coverage declaration complete
        Keep(value); // @goto declaration @ref declaration @not-ref field @rename declaration safe
    }

    void PatternAndOut(string text, object input) {
        if (int.TryParse(text, out var parsed)) { // @def parsed @coverage parsed complete
            Keep(parsed); // @goto parsed @ref parsed @rename parsed safe
        }
        Keep(parsed); // @goto parsed @ref parsed @rename parsed safe
        if (!(input is HeaderResource resource)) return; // @def pattern=resource @coverage pattern complete
        Keep(resource); // @goto pattern @ref pattern @rename pattern safe
    }
}
