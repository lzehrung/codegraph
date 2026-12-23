#include "a.h"
int use(Node_plain* n, Node_plain& r) {
  Node_plain l;
  n->line(); // @goto plain_line
  (void)n->count; // @goto plain_count
  r.line(); // @goto plain_line
  l.line(); // @goto plain_line
  return 0;
  
}
