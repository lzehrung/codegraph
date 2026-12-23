class Node_def { public: 
  int line() const; // @def def_line=line
  
  int count; // @def def_count=count
  Node_def* next() const; protected: int prot; };
namespace noise_def {
  struct Node_def {
    int line() const; // @def def_line_decoy=line
    int count; // @def def_count_decoy=count
  };
}
