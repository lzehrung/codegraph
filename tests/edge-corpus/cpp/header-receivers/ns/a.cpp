#include "a.h"
namespace ns_ns {
int use(Node_ns* n, Node_ns& r) {
  Node_ns l;
  n->line(); // @goto ns_line @known-gap missing_cpp_ns_n_line observed=not_found
  (void)n->count; // @goto ns_count @known-gap missing_cpp_ns_n_count observed=not_found
  r.line(); // @goto ns_line @known-gap missing_cpp_ns_r_line observed=not_found
  l.line(); // @goto ns_line @known-gap missing_cpp_ns_l_line observed=not_found
  return 0;
  
}
}
