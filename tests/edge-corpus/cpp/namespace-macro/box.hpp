#pragma once
#include "config.hpp"

LIB_NAMESPACE_BEGIN // @goto namespaceBegin=LIB_NAMESPACE_BEGIN @ref namespaceBegin
class Box { // @def box=Box
 public:
  Box(int initial = 1) // @def initial
      : value_(initial) {} // @goto value=value_ @goto initial @ref value @ref initial
  int size() const { return value_; } // @def size @goto value=value_ @ref value
 private:
  int value_; // @def value=value_
};
LIB_NAMESPACE_END // @goto namespaceEnd=LIB_NAMESPACE_END @ref namespaceEnd
