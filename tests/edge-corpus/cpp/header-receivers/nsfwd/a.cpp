#include "a.h"
namespace ns_nsfwd {
int use(Node_nsfwd* n, Node_nsfwd& r) {
  Node_nsfwd l;
  n->line(); // @goto nsfwd_line @known-gap missing_cpp_nsfwd_n_line observed=not_found
  (void)n->count; // @goto nsfwd_count @known-gap missing_cpp_nsfwd_n_count observed=not_found
  r.line(); // @goto nsfwd_line @known-gap missing_cpp_nsfwd_r_line observed=not_found
  l.line(); // @goto nsfwd_line @known-gap missing_cpp_nsfwd_l_line observed=not_found
  return 0;
  
}
}
