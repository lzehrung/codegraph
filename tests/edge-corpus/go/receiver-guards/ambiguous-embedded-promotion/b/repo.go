package b

type Other struct{}

func (r *Other) Save() int { return 2 } // @def ambiguous_embedded_promotion_forbidden2=Save
