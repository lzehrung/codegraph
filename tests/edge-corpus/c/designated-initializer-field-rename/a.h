struct Repo { // @rename designated_initializer_field_rename unsafe
  int count; // @def designated_initializer_field_rename=count @coverage designated_initializer_field_rename partial
};

struct Decoy { int count; }; // @def designated_initializer_field_rename_decoy=count
