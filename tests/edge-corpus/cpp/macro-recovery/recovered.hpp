#pragma once
#define EDGE_INLINE inline
#define EDGE_NOEXCEPT noexcept
namespace recovered {
struct Settings {
    Settings(int initial, int limit);
    Settings(const Settings& source);
    int initial_;
    int limit_;
};
EDGE_INLINE Settings::Settings(int initial, int limit) // @def recoveredInitial=initial @def recoveredLimit=limit
    : initial_(initial), // @ref recoveredInitial @goto recoveredInitial=initial
      limit_(limit) {} // @ref recoveredLimit @goto recoveredLimit=limit
EDGE_INLINE Settings::Settings(const Settings& source) // @def recoveredSource=source
    : initial_(source.initial_), // @ref recoveredSource @goto recoveredSource=source
      limit_(source.limit_) {} // @ref recoveredSource @goto recoveredSource=source
EDGE_INLINE int twice(const int& amount) EDGE_NOEXCEPT { // @def recoveredAmount=amount
    return amount * 2; // @ref recoveredAmount @goto recoveredAmount=amount
}
int unrelated(int amount) { return amount; } // @not-ref recoveredAmount
}

#define EDGE_BEGIN namespace view {
#define EDGE_EXPORT
#define EDGE_END }
EDGE_BEGIN
EDGE_EXPORT
template <typename Char> class View {
 private:
  const Char* data_; // @def recoveredData=data_ @coverage recoveredData partial
 public:
  View(const Char* s) : data_(s) {} // @goto recoveredData=data_ @ref recoveredData
  auto get() const -> const Char* { return data_; } // @goto recoveredData=data_ @ref recoveredData
};
EDGE_END
int unrelated_data(const char* data_) { return *data_; } // @not-ref recoveredData
