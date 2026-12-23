package a

type Repo struct{}

func (r *Repo) Save() int { return 1 } // @def ambiguous_embedded_promotion_forbidden1=Save
