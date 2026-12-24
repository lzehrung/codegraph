int value() { return 1; } // @def outer=value
int get();
void keep(int n);

void run() {
    keep(value()); // @goto outer @ref outer
    // A block for the condition alone would fail both branches; no scope leaks to the next call.
    if (int value = get()) { // @def conditional=value @coverage conditional complete
        keep(value); // @goto conditional @ref conditional @not-ref outer @rename conditional safe
        if (int value = get()) { // @def nested=value @coverage nested complete
            keep(value); // @goto nested @ref nested @not-ref conditional @rename nested safe
        }
        keep(value); // @goto conditional @ref conditional @not-ref nested
    } else {
        keep(value); // @goto conditional @ref conditional @not-ref outer @rename conditional safe
    }
    keep(value()); // @goto outer @ref outer @not-ref conditional
    if (int value = get(); // @def initializer=value @coverage initializer complete
        value) { // @goto initializer @ref initializer @rename initializer safe
        keep(value); // @goto initializer @ref initializer @not-ref conditional @rename initializer safe
    } else {
        keep(value); // @goto initializer @ref initializer @rename initializer safe
    }
    keep(value()); // @goto outer @ref outer @not-ref initializer
    while (int value = get()) // @def loop=value @coverage loop complete
        keep(value); // @goto loop @ref loop @not-ref outer @rename loop safe
    keep(value()); // @goto outer @ref outer @not-ref loop
    switch (int value = get()) { // @def selection=value @coverage selection complete
        default: keep(value); // @goto selection @ref selection @not-ref outer @rename selection safe
    }
    keep(value()); // @goto outer @ref outer @not-ref selection
    switch (int value = get(); // @def selectionInit=value @coverage selectionInit complete
            value) { // @goto selectionInit @ref selectionInit @rename selectionInit safe
        default: keep(value); // @goto selectionInit @ref selectionInit @rename selectionInit safe
    }
    keep(value()); // @goto outer @ref outer @not-ref selectionInit
    try {
        keep(value()); // @goto outer @ref outer @not-ref caught
    } catch (const int& value) { // @def caught=value @coverage caught complete
        keep(value); // @goto caught @ref caught @not-ref outer @rename caught safe
    }
    keep(value()); // @goto outer @ref outer @not-ref caught
    for (int value = 0; ; ) { // @def ordinaryFor=value @coverage ordinaryFor complete
        keep(value); // @goto ordinaryFor @ref ordinaryFor @not-ref outer @rename ordinaryFor safe
        break;
    }
    keep(value()); // @goto outer @ref outer @not-ref ordinaryFor
}
