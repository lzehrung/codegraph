#include "model.hpp"
#include "api.h"
namespace /*#namespaceAgain*/app {
int /*@row*/Row::/*#runDef*/run() const { return 7; }
const char *Row::what() const noexcept { return "row"; }
int /*#overIntDef*/pick(int n) { return n; }
int /*#overDoubleDef*/pick(double n) { return static_cast<int>(n); }
template <> struct /*#boxInt*/Box<int> { int value; };
}
using namespace /*@namespace*/app;
using app::pick;
template <class T> int dependent(T value) { return value./*?*/run(); }
int launch() {
  /*@row*/Row /*#local*/row;
  int (*/*#pointer*/pointer)(int) = /*@overInt*/pick;
  auto use = [&] { return /*@macro*/PASS(/*@local*/row./*@runDecl*/run()); };
  /*@mode*/Mode status = Mode::/*@ready*/ready;
  if (use() == 7) goto /*@label*/done;
  /*#label*/done: return /*@cPrototype*/from_c(/*@pointer*/pointer(/*@overInt*/pick(2))) + /*@overDouble*/pick(1.5);
}
#ifdef OPTIONAL_PATH
int /*?*/disabled() { return pick(0); }
#else
int /*#enabled*/enabled() { return pick(0); }
#endif
