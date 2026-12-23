#include "a.h"
double use(Item *p) {
  (void)p->count; // @goto anon_count @known-gap missing_header_anon_count observed=not_found
  Item l = {0};
  (void)l.value; // @goto anon_value @known-gap missing_header_anon_local observed=not_found
  return p->value; // @goto anon_value @known-gap missing_header_anon_pointer observed=not_found
}
