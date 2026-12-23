package store

type Repo struct{} // @def repo_type=Repo @coverage repo_type complete

func (*Repo) Save() {} // @def repo_save=Save

type Box[T any] struct{} // @def box_type=Box

func (*Box[T]) Get() {} // @def box_method=Get
