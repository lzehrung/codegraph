#include "a.h"
int run(void) {
  struct Repo r = { .count = 1 }; // @ref designated_initializer_field_rename @known-gap missing_designated_initializer_field_rename_ref observed=none
  return r.count;
}
