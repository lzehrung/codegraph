class Node_inh { public: 
  int line() const; // @def inh_line=line
  
  int count; // @def inh_count=count
  Node_inh* next() const; protected: int prot; };
class El : public Node_inh { public: int own; };
namespace noise_inh {
  struct Node_inh {
    int line() const; // @def inh_line_decoy=line
    int count; // @def inh_count_decoy=count
  };
}
