#include "a.h"
int W::use(Node_method* n, Node_method& r) {
  Node_method l;
  n->line(); // @goto method_line
  (void)n->count; // @goto method_count
  r.line(); // @goto method_line
  l.line(); // @goto method_line
  return f->count; // @goto method_count @known-gap missing_cpp_method_f_count observed=not_found
  
}
