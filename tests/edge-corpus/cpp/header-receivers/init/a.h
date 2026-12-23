class Node_init { public: 
  int line() const; // @def init_line=line
  
  int count; // @def init_count=count
  Node_init* next() const; protected: int prot; };
namespace noise_init {
  struct Node_init {
    int line() const; // @def init_line_decoy=line
    int count; // @def init_count_decoy=count
  };
}
