package main

import (
	"ex.com/guard21/a"
	"ex.com/guard21/b"
)

type Main struct {
	a.Repo
	b.Other
}

func (m *Main) Run() int {
	// The embedded structs declare Save at the same depth.
	return m.Save() // @goto not_found=Save @not-ref ambiguous_embedded_promotion_forbidden1 @not-ref ambiguous_embedded_promotion_forbidden2
}
