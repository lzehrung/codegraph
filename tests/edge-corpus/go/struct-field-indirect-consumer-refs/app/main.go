package main

import "ex.com/m/holder"

func read(h *holder.Holder) int {
	return h.Repo.Count // @ref struct_field_indirect_consumer_refs @known-gap missing_struct_field_indirect_consumer_refs_ref observed=none
}
