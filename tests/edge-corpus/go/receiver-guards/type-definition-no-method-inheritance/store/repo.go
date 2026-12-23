package store

type Repo struct{ Count int }

func (r *Repo) Save() int { return 1 } // @def type_definition_no_method_inheritance_forbidden1=Save
