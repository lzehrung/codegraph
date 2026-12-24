#include "a.h"
int run(struct Repo *r) {
  return r->save(1); // @goto func_ptr_field_vs_free_fn
}
int run_prefixed(struct Repo *r) {
  return r->prefixed(1); // @goto prefixed_ptr_field @not-ref prefixed_ptr_field_decoy
}
int save_callback(struct Repo *r) {
  Callback callback = r->prefixed; // @goto prefixed_typedef=Callback
  return callback(1);
}
