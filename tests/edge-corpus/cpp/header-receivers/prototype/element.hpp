#include <cstddef>
#include <cstdint>
class Element {
public:
  int value; // @def stored_value=value
  int Query(int* value) const; // @def query_value=value @goto query_value @known-gap wrong_cpp_prototype_pointer observed=set_value
  int QueryB(bool* value) const; // @def query_b_value=value @goto query_b_value @known-gap wrong_cpp_prototype_bool_pointer observed=set_value
  void Set(float value); // @def set_value=value @goto set_value
  int Read() const {
    return value; // @goto stored_value @known-gap wrong_cpp_prototype_member_value observed=set_value
  }
};
namespace noise {
  using uint8_t = unsigned; // @def enum_base_decoy=uint8_t
  using size_t = unsigned; // @def size_type_decoy=size_t
}
enum class Mode : std::uint8_t { A }; // @goto not_found=uint8_t
std::size_t f(); // @goto not_found=size_t
struct Free { std::size_t n; }; // @goto not_found=size_t
inline int count = 1; // @def outside_count=count
int query(int* count); // @def query_count=count @goto query_count
int queryb(bool* count); // @def query_b_count=count @goto query_b_count
int defaultSize(int n =
  count); // @goto outside_count @known-gap wrong_cpp_prototype_default_scope observed=query_b_count
