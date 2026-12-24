#include "base.hpp"
namespace app {
struct Middle : public Root {}; // @def chainMiddle=Middle @goto chainRoot=Root
class Child : private Middle { // @goto chainMiddle=Middle
public:
  int use_chain();
};
}
