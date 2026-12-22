#include "a.h"
int use(const Node_constp* n, const Node_constp& r) {
  Node_constp l;
  n->line(); // @goto constp_line
  (void)n->count; // @goto constp_count
  r.line(); // @goto constp_line
  l.line(); // @goto constp_line
  return 0;
  
}
