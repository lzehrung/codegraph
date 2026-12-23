#include "a.h"
namespace ns_nsfwd {
int use(Node_nsfwd* n, Node_nsfwd& r) {
  Node_nsfwd l;
  n->line(); // @goto nsfwd_line
  (void)n->count; // @goto nsfwd_count
  r.line(); // @goto nsfwd_line
  l.line(); // @goto nsfwd_line
  return 0;
  
}
}
