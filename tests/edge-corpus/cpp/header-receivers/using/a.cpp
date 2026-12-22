#include "a.h"
using namespace ns_using;
int use(Node_using* n, Node_using& r) {
  Node_using l;
  n->line(); // @goto using_line @known-gap missing_cpp_using_n_line observed=not_found
  (void)n->count; // @goto using_count @known-gap missing_cpp_using_n_count observed=not_found
  r.line(); // @goto using_line @known-gap missing_cpp_using_r_line observed=not_found
  l.line(); // @goto using_line @known-gap missing_cpp_using_l_line observed=not_found
  return 0;
  
}
