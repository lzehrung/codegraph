#include "a.h"
int use(Node_fwd* n, Node_fwd& r) {
  Node_fwd l;
  n->line(); // @goto fwd_line
  (void)n->count; // @goto fwd_count
  r.line(); // @goto fwd_line
  l.line(); // @goto fwd_line
  return 0;
  
}
