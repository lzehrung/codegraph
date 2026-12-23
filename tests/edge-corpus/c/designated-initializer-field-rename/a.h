struct Repo { // @rename designated_initializer_field_rename unsafe @known-gap wrong_designated_initializer_field_rename observed=safe
  int count; // @def designated_initializer_field_rename=count @coverage designated_initializer_field_rename partial @known-gap wrong_designated_initializer_field_rename_coverage observed=complete
};

struct Decoy { int count; }; // @def designated_initializer_field_rename_decoy=count
