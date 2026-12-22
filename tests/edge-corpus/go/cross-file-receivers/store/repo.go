package store

type Repo struct{ Count int } // @def owner_Count=Count

func (r *Repo) Save(x int) int { return x } // @def owner_Save=Save

func Make() int { return 1 } // @def owner_Make=Make
