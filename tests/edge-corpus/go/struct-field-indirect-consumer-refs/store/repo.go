package store

type Repo struct { // @rename struct_field_indirect_consumer_refs unsafe
	Count int // @def struct_field_indirect_consumer_refs=Count @coverage struct_field_indirect_consumer_refs partial
}

type Decoy struct{ Count int } // @def struct_field_indirect_consumer_refs_decoy=Count
