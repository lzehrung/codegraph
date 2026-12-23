package store

type Repo struct{ Count int } // @def owner_Count=Count

func (r *Repo) Save(x int) int { return x } // @def owner_Save=Save
func (r *Repo) secret() int { return r.Count } // @def owner_secret=secret

func Make() int { return 1 } // @def owner_Make=Make
