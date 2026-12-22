namespace ns_nsfwd {
class Node_nsfwd;
class Node_nsfwd { public: 
  int line() const; // @def nsfwd_line=line
  
  int count; // @def nsfwd_count=count
  Node_nsfwd* next() const; protected: int prot; };
}
namespace noise_nsfwd {
  struct Node_nsfwd {
    int line() const; // @def nsfwd_line_decoy=line
    int count; // @def nsfwd_count_decoy=count
  };
}
