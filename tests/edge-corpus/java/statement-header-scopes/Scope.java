class HeaderItems {
    int[] items() { return new int[] { 1 }; }
}

class HeaderResource implements AutoCloseable {
    public void close() {}
}

class Scope {
    private HeaderItems value = new HeaderItems(); // @def field=value

    static void keep(Object item) {}
    static HeaderResource open() { return new HeaderResource(); }

    void run() {
        keep(value); // @goto field @ref field
        // Without the basic for scope, its counter captures the read following the loop.
        for (int value = 0; // @def loop=value @coverage loop complete
             value < 3; // @goto loop @ref loop @not-ref field @rename loop safe
             value++) { // @goto loop @ref loop @rename loop safe
            for (int inner = 0; inner < 1; inner++) {
                keep(value); // @goto loop @ref loop @not-ref field @rename loop safe
            }
        }
        keep(value); // @goto field @ref field @not-ref loop
        for (int value = 1; ; ) { // @def next=value @coverage next complete
            keep(value); // @goto next @ref next @not-ref loop @rename next safe
            break;
        }
        keep(value); // @goto field @ref field @not-ref next

        // The enhanced loop reads its collection outside the iteration variable.
        for (int value : // @def enhanced=value @coverage enhanced complete
             value.items()) { // @goto field @ref field @not-ref enhanced
            keep(value); // @goto enhanced @ref enhanced @not-ref field @rename enhanced safe
        }
        try (HeaderResource value = open()) { // @def resource=value @coverage resource complete
            keep(value); // @goto resource @ref resource @not-ref field @rename resource safe
        } catch (RuntimeException value) { // @def caught=value @coverage caught complete
            keep(value); // @goto caught @ref caught @not-ref resource @rename caught safe
        }
        java.util.function.Consumer<Integer> body = value -> // @def lambda=value @coverage lambda complete
            keep(value); // @goto lambda @ref lambda @not-ref field @rename lambda safe
        keep(value); // @goto field @ref field @not-ref lambda @not-ref caught @not-ref resource @not-ref enhanced
    }
}
