#include "api.h"
typedef struct /*#forward*/ApiData Alias;
struct /*#tag*/ApiData { int value; };
int /*#cDefinition*/from_c(int /*#arg*/value) { return /*@arg*/value + 1; }
