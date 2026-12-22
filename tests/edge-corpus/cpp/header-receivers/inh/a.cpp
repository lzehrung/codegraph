#include "a.h"
int use(El* n, El& r) {
  El l;
  n->line(); // @goto inh_line @known-gap missing_cpp_inh_n_line observed=not_found
  (void)n->count; // @goto inh_count @known-gap missing_cpp_inh_n_count observed=not_found
  r.line(); // @goto inh_line @known-gap missing_cpp_inh_r_line observed=not_found
  l.line(); // @goto inh_line @known-gap missing_cpp_inh_l_line observed=not_found
  return 0;
  
}
