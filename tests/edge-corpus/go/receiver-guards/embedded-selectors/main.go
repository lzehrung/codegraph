package example

import (
	"io"

	"example.test/embedded/store"
)

type direct struct{} // @def local_type=direct @coverage local_type complete

func (direct) Save() {} // @def direct_save=Save

type wrapper struct{ direct } // @ref local_type

func fromSameFile(w wrapper) {
	w.direct.Save() // @goto local_type @ref local_type @rename local_type safe @goto direct_save @ref direct_save
}

var base = wrapper{direct: direct{}}

type localAlias = store.Repo // @def alias=localAlias @coverage alias partial @rename alias unsafe

type aliased struct{ *localAlias } // @ref alias

var keyedAlias = aliased{localAlias: nil} // @goto alias

func fromAlias(w aliased) {
	w.localAlias.Save() // @goto alias @ref alias @goto repo_save @ref repo_save
}

type qualified struct{ *store.Repo } // @ref repo_type

var keyed = qualified{Repo: nil} // @goto repo_type @rename repo_type unsafe doubt=pkg-name-shadowed-before-var/main.go:8:15

func fromQualified(w qualified) {
	w.Repo.Save() // @goto repo_type @ref repo_type @rename repo_type unsafe doubt=pkg-name-shadowed-before-var/main.go:8:15 @not-ref repo_decoy @goto repo_save @ref repo_save @not-ref direct_save
	w.Save() // @goto repo_save
}

type Repo struct{} // @def repo_decoy=Repo

type Reader struct{} // @def reader_decoy=Reader

type unindexed struct{ io.Reader }

func fromExternal(w unindexed) {
	_ = w.Reader // @goto not_found=Reader @not-ref reader_decoy
}

type Value struct{} // @def case_type=Value

func switchValue(v any) {
	switch Value := v.(type) { // @def case_binding=Value @coverage case_binding partial @rename case_binding unsafe
	case Value: // @goto case_type @ref case_type @not-ref case_binding
		_ = Value // @goto case_binding @ref case_binding @not-ref case_type
	default:
		_ = Value
	}
}

type Error struct{} // @def error_type=Error

type otherError struct{}

func (otherError) Error() string { return "decoy" } // @def error_decoy=Error

func (
	_ Error,
) Error() string { return "real" } // @def error_method=Error

func sameName(e *Error) string {
	return e.Error() // @goto error_method @ref error_method @not-ref error_type @not-ref error_decoy
}

type gen struct{ store.Box[int] } // @ref box_type

var boxed = store.Box[int]{} // @ref box_type

var genLit = gen{Box: boxed} // @goto box_type @ref box_type

func fromGeneric(g gen) {
	_ = g.Box // @goto box_type @ref box_type
}

func generic(b *store.Box[int]) {
	b.Get() // @goto box_method @known-gap missing_generic_written_receiver observed=not_found
}
