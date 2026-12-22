namespace ns_using {
class Node_using { public: 
  int line() const; // @def using_line=line
  
  int count; // @def using_count=count
  Node_using* next() const; protected: int prot; };
}
namespace noise_using {
  struct Node_using {
    int line() const; // @def using_line_decoy=line
    int count; // @def using_count_decoy=count
  };
}
