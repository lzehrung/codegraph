#include "a.h"
int Node_def::line() const {
  return count;
  
}
int use(Node_def* n, Node_def& r) {
  Node_def l;
  n->line(); // @goto def_line
  (void)n->count; // @goto def_count
  r.line(); // @goto def_line
  l.line(); // @goto def_line
  return 0;
}
