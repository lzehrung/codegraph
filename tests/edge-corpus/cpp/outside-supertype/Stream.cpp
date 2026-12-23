#include <external.hpp>

struct Writer : external::Stream {
  void flush() final {} // @def external_stream_flush=flush @rename external_stream_flush unsafe
};
