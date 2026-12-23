package store

type Repo struct{}

func (r *Repo) Save() int { return 1 } // @def pkg_name_shadowed_before_var_forbidden1=Save
