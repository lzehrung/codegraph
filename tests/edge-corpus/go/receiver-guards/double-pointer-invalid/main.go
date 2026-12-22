package main

import "ex.com/guard19/store"

func run(pp **store.Repo) int {
	// In Go, `**store.Repo` has an empty method set; `pp.Save()` is a compile error.
	return pp.Save() // @goto not_found=Save
}
