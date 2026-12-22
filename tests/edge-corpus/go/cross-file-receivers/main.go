package main

import "ex.com/m/store"

type Main struct {
	repo *store.Repo
	store.Repo
}

func a(p *store.Repo) int { return p.Save(1) } // @goto owner_Save @known-gap missing_cross_param observed=not_found
func (m *Main) b() int { return m.repo.Save(1) } // @goto owner_Save @known-gap missing_cross_this_field observed=not_found
func d() int { var l *store.Repo = nil; return l.Save(1) } // @goto owner_Save @known-gap missing_cross_typed_local observed=not_found
func e() int { l := &store.Repo{}; return l.Save(1) } // @goto owner_Save
func f() int { return store.Make() } // @goto owner_Make
func g(p *store.Repo) int { return p.Count } // @goto owner_Count @known-gap missing_cross_field_read observed=not_found
func (m *Main) h() int { return m.Save(1) } // @goto owner_Save @known-gap missing_cross_embedded observed=not_found
func i(rs []*store.Repo) { for _, q := range rs { q.Save(1) } } // @goto owner_Save @known-gap missing_cross_loop observed=not_found
