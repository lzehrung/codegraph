#include "a.h"
int run(void) {
  struct Repo r = { .count = 1 }; // @ref designated_initializer_field_rename @rename designated_initializer_field_rename safe @not-ref designated_initializer_field_rename_decoy
  return r.count; // @ref designated_initializer_field_rename
}
