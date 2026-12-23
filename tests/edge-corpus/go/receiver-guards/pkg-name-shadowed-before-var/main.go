package main

import "ex.com/guard22/store"

func run() int {
	store := 1
	_ = store
	var p *store.Repo
	// Local `store := 1` shadows package name `store` in this block, so `*store.Repo` is a compile error.
	return p.Save() // @goto not_found=Save
}
