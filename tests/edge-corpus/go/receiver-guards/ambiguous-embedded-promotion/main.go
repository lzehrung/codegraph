package main

import (
	"ex.com/guard21/a"
	"ex.com/guard21/b"
)

type Main struct {
	a.Repo
	b.Repo
}

func (m *Main) Run() int {
	// `a.Repo` and `b.Repo` are embedded at equal depth and both declare `Save`, so `m.Save()` is ambiguous.
	return m.Save() // @goto not_found=Save
}
