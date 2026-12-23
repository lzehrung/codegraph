#pragma once

namespace toolkit {
class Widget {};

inline int buildWidget() {
  return 1;
}
} // namespace toolkit

namespace aliases {
using toolkit::Widget;
}

namespace sizing::model {
inline namespace v1 {
struct Node { int measure() const { return 1; } };
}
}
namespace decoy {
struct Node { int measure() const { return -1; } };
}
