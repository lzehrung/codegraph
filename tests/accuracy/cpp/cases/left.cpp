static int /*#left*/chosen() { return 1; }
#include "context.hpp"
int /*#externalLeft*/separate_entry() { return chosen(); }
int left_program() { return /*@externalLeft*/separate_entry(); }
