#include "a.h"
int run(struct Repo *r) {
  return r->save(1); // @goto func_ptr_field_vs_free_fn @known-gap missing_func_ptr_field_vs_free_fn observed=not_found
}
