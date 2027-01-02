#pragma once
int Q_OBJECT = 0; // @def ordinaryName=Q_OBJECT
#include "config.hpp"

class Widget {
  Q_OBJECT // @goto macro=Q_OBJECT @ref macro @not-ref ordinaryName
 public:
  Widget(int initial) // @def qtInitial=initial
      : value_(initial) {} // @goto qtValue=value_ @goto qtInitial=initial @ref qtValue @ref qtInitial
  int area() const { return value_; } // @def qtArea=area @goto qtValue=value_ @ref qtValue
 private:
  int value_; // @def qtValue=value_
};
