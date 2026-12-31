static int /*#right*/chosen() { return 2; }
#include "context.hpp"
int /*#externalRight*/separate_entry() { return chosen(); }
int right_program() { return /*@externalRight*/separate_entry(); }
