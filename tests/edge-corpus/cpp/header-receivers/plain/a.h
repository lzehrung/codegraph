class Node_plain { public: 
  int line() const; // @def plain_line=line
  
  int count; // @def plain_count=count
  Node_plain* next() const; protected: int prot; };
namespace noise_plain {
  struct Node_plain {
    int line() const; // @def plain_line_decoy=line
    int count; // @def plain_count_decoy=count
  };
}
