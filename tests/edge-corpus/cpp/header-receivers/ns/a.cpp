#include "a.h"
namespace ns_ns {
int use(Node_ns* n, Node_ns& r) {
  Node_ns l;
  n->line(); // @goto ns_line
  (void)n->count; // @goto ns_count
  r.line(); // @goto ns_line
  l.line(); // @goto ns_line
  return 0;
  
}
}
