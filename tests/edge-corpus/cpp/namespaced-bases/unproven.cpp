#include "base.hpp"
#include <external_base.hpp>
namespace ambiguous {
using namespace app;
using namespace noise;
struct Ambiguous : Base { // @goto not_found=Base @not-ref appBase @not-ref noiseBase
  int use_ambiguous() { return run(); } // @goto not_found=run @not-ref appRun @not-ref noiseRun
};
}
#define BASE_MACRO app::Base
struct Macro : BASE_MACRO { // @goto not_found=BASE_MACRO
  int use_macro() { return run(); } // @goto not_found=run @not-ref appRun @not-ref noiseRun
};
struct External : external::Base { // @goto not_found=Base @not-ref appBase @not-ref noiseBase
  int use_external() { return this->run(); } // @goto not_found=run @not-ref appRun @not-ref noiseRun
};
#include "macro-shadow.hpp"
namespace app {
struct MacroShadow : Base { // @goto not_found=Base @not-ref appBase @not-ref noiseBase
  int use_macro_shadow() { return this->run(); } // @goto not_found=run @not-ref appRun @not-ref noiseRun
};
}
