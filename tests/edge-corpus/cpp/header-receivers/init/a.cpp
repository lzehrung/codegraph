#include "a.h"
int use(Node_init* p) {
  Node_init* n = p;
  Node_init& r = *p;
  Node_init l;
  n->line(); // @goto init_line
  (void)n->count; // @goto init_count
  r.line(); // @goto init_line
  l.line(); // @goto init_line
  for (const Node_init* q = p;
  q;
  q = q->next()) {
    q->line(); // @goto init_line @known-gap missing_cpp_init_q_line observed=not_found
  }
  return 0;
  
}
