static int value = 10; /* @def outer=value @coverage outer complete */
int scope(void) {
    int total = value; /* @goto outer @ref outer */
    /* Control: C already scopes the basic for declaration. */
    for (int value = 0; /* @def iteration=value @coverage iteration complete */
         value < 3; /* @goto iteration @ref iteration @not-ref outer */
         ++value) { /* @goto iteration @ref iteration */
        total += value; /* @goto iteration @ref iteration @not-ref outer */
    }
    return total + value; /* @goto outer @ref outer @not-ref iteration */
}
