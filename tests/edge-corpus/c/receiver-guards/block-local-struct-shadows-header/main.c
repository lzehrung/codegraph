#include "a.h"
int run(void) {
  struct Repo { int count; }; // @def block_local_struct_shadows_header=count
  struct Repo r;
  return r.count; // @goto block_local_struct_shadows_header
}
