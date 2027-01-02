#include "widget.hpp"

namespace decoy {
struct Widget {
  int value_; // @def otherValue=value_
  int area() const { return value_; } // @def otherArea=area @not-ref qtValue
};
}

int readArea(const Widget& widget, const decoy::Widget& other) {
  return widget.area() // @goto qtArea=area @ref qtArea @not-ref otherArea
      + other.area(); // @goto otherArea=area @ref otherArea @not-ref qtArea
}
