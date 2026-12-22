package other

type Other struct{ Count int } // @def decoy_Count=Count
func (o *Other) Save(x int) int { return -x } // @def decoy_Save=Save
func Make() int { return -1 } // @def decoy_Make=Make
