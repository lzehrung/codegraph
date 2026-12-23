class Node_constp { public: 
  int line() const; // @def constp_line=line
  
  int count; // @def constp_count=count
  Node_constp* next() const; protected: int prot; };
namespace noise_constp {
  struct Node_constp {
    int line() const; // @def constp_line_decoy=line
    int count; // @def constp_count_decoy=count
  };
}
