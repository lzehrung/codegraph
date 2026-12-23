#include "a.h"
using namespace ns_using;
int use(Node_using* n, Node_using& r) {
  Node_using l;
  n->line(); // @goto using_line
  (void)n->count; // @goto using_count
  r.line(); // @goto using_line
  l.line(); // @goto using_line
  return 0;
  
}
