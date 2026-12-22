class Node_chain { public: 
  int line() const; // @def chain_line=line
  
  int count; // @def chain_count=count
  Node_chain* next() const; protected: int prot; };
namespace noise_chain {
  struct Node_chain {
    int line() const; // @def chain_line_decoy=line
    int count; // @def chain_count_decoy=count
  };
}
