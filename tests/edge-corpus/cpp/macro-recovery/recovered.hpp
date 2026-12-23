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
