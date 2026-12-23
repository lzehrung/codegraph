class Node_fwd;
class Node_fwd { public: 
  int line() const; // @def fwd_line=line
  
  int count; // @def fwd_count=count
  Node_fwd* next() const; protected: int prot; };
namespace noise_fwd {
  struct Node_fwd {
    int line() const; // @def fwd_line_decoy=line
    int count; // @def fwd_count_decoy=count
  };
}
