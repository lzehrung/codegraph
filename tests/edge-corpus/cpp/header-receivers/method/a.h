class Node_method { public: 
  int line() const; // @def method_line=line
  
  int count; // @def method_count=count
  Node_method* next() const; };
class W { public: int use(Node_method* n, Node_method& r); Node_method* f; };
namespace noise_method {
  struct Node_method {
    int line() const; // @def method_line_decoy=line
    int count; // @def method_count_decoy=count
  };
}
