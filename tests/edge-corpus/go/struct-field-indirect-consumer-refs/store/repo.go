package store

type Repo struct { // @rename struct_field_indirect_consumer_refs unsafe @known-gap wrong_struct_field_indirect_consumer_refs observed=safe
	Count int // @def struct_field_indirect_consumer_refs=Count @coverage struct_field_indirect_consumer_refs partial @known-gap wrong_struct_field_indirect_consumer_refs_coverage observed=complete
}

type Decoy struct{ Count int } // @def struct_field_indirect_consumer_refs_decoy=Count
