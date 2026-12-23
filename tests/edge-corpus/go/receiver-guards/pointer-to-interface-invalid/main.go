package main

import "ex.com/guard18/store"

func run(p *store.Repo) int {
	// In Go, a pointer to an interface (`*store.Repo`) has an empty method set; `p.Save()` is a compile error.
	return p.Save() // @goto not_found=Save
}
