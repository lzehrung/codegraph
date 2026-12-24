#include "base.hpp"
namespace imported {
using app::Base;
struct Imported : Base { // @goto appBase=Base @not-ref noiseBase
  int use_import() { return run(); } // @goto appRun=run @ref appRun @not-ref noiseRun
};
}
