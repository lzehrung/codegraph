#include "box.hpp"
#include "other.hpp"

int from_outside() {
  lib::Box b; // @goto box=Box @not-ref otherBox
  lib::Box c; // @ref box @not-ref otherBox
  return b.size() // @goto size @not-ref otherSize @known-gap namespace_macro_does_not_prove_receiver observed=not_found
      + c.size(); // @ref size @not-ref otherSize @known-gap namespace_macro_does_not_prove_receiver observed=none
}

LIB_NAMESPACE_BEGIN // @goto namespaceBegin=LIB_NAMESPACE_BEGIN
int from_inside() {
  Box b; // @goto box=Box @not-ref otherBox
  Box c; // @ref box @not-ref otherBox
  return b.size() // @goto size @not-ref otherSize
      + c.size(); // @ref size @not-ref otherSize
}
LIB_NAMESPACE_END // @goto namespaceEnd=LIB_NAMESPACE_END
