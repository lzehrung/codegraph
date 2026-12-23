#include "a.h"
int use(Node_fwd* n, Node_fwd& r) {
  Node_fwd l;
  n->line(); // @goto fwd_line @known-gap missing_cpp_fwd_n_line observed=not_found
  (void)n->count; // @goto fwd_count @known-gap missing_cpp_fwd_n_count observed=not_found
  r.line(); // @goto fwd_line @known-gap missing_cpp_fwd_r_line observed=not_found
  l.line(); // @goto fwd_line @known-gap missing_cpp_fwd_l_line observed=not_found
  return 0;
  
}
