#include "a.h"
int use(Node_chain* n) {
  n->next()->line(); // @goto chain_line @known-gap missing_cpp_chain_next_line observed=not_found
  return 0;
  
}
