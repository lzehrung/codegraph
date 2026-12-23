namespace ns_ns {
class Node_ns { public: 
  int line() const; // @def ns_line=line
  
  int count; // @def ns_count=count
  Node_ns* next() const; protected: int prot; };
}
namespace noise_ns {
  struct Node_ns {
    int line() const; // @def ns_line_decoy=line
    int count; // @def ns_count_decoy=count
  };
}
