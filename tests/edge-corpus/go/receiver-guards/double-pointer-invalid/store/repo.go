package store

type Repo struct{}

func (r *Repo) Save() int { return 1 } // @def double_pointer_invalid_forbidden1=Save
