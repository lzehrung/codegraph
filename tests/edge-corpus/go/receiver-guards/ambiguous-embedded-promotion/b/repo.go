package b

type Repo struct{}

func (r *Repo) Save() int { return 2 } // @def ambiguous_embedded_promotion_forbidden2=Save
