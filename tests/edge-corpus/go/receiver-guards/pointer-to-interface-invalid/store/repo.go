package store

type Repo interface {
	Save() int // @def pointer_to_interface_invalid_forbidden1=Save
}
