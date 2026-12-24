#include "a.h"
int use(El* n, El& r) {
  El l;
  n->line(); // @goto inh_line
  (void)n->count; // @goto inh_count
  r.line(); // @goto inh_line
  l.line(); // @goto inh_line
  return 0;
  
}
