package main

import "ex.com/guard20/store"

type MyRepo store.Repo

func run(m *MyRepo) int {
	// `type MyRepo store.Repo` creates a new defined type with no methods; `m.Save()` is a compile error.
	return m.Save() // @goto not_found=Save
}
