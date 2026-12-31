#include "box.hpp"
#include "other.hpp"

int from_outside() {
  lib::Box b; // @goto box=Box @not-ref otherBox @known-gap missing_class_after_namespace_macro observed=not_found
  lib::Box c; // @ref box @not-ref otherBox @known-gap missing_class_after_namespace_macro observed=none
  return b.size() // @goto size @not-ref otherSize @known-gap missing_class_after_namespace_macro observed=not_found
      + c.size(); // @ref size @not-ref otherSize @known-gap missing_class_after_namespace_macro observed=none
}

LIB_NAMESPACE_BEGIN
int from_inside() {
  Box b; // @goto box=Box @not-ref otherBox @known-gap missing_class_after_namespace_macro observed=not_found
  Box c; // @ref box @not-ref otherBox @known-gap missing_class_after_namespace_macro observed=none
  return b.size() // @goto size @not-ref otherSize @known-gap missing_class_after_namespace_macro observed=not_found
      + c.size(); // @ref size @not-ref otherSize @known-gap missing_class_after_namespace_macro observed=none
}
LIB_NAMESPACE_END
