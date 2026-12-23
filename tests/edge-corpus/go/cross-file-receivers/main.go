package main

import (
	"ex.com/m/store"
	wire "ex.com/m/other"
)

func a(p *store.Repo) int { return p.Save(1) } // @goto owner_Save
func (m *Main) b() int { return m.repo.Save(1) } // @goto owner_Save
func d() int { var l *store.Repo = nil; return l.Save(1) } // @goto owner_Save
func e() int { l := &store.Repo{}; return l.Save(1) } // @goto owner_Save
func f() int { return store.Make() } // @goto owner_Make
func g(p *store.Repo) int { return p.Count } // @goto owner_Count
func (m *Main) h() int { return m.Save(1) } // @goto owner_Save
func i(rs []*store.Repo) { for _, q := range rs { q.Save(1) } } // @goto owner_Save
func mapValues(rs map[string]*store.Repo) { for _, q := range rs { q.Save(1) } } // @goto owner_Save
func (m *Main) promotedField() int { return m.Count } // @goto owner_Count
func aliasParameter(p *Alias) int { return p.Save(1) } // @goto owner_Save
func decoy(w *wire.Other) int { return w.Save(1) } // @goto decoy_Save

func shadowedAfterType(p *store.Repo) int {
	store := 0
	return p.Save(store) // @goto owner_Save
}

func packageShadow(store int) int {
	return store.Make() // @goto not_found=Make @not-ref owner_Make
}

func typeShadow(ShadowType int) int {
	return ShadowType.Save(1) // @goto not_found=Save @not-ref shadowed_Save
}

func localShadow(s *store.Repo, other int) {
	{
		s := other
		s.Save(1) // @goto not_found=Save @not-ref owner_Save
	}
}

func privateMember(p *store.Repo) int {
	return p.secret() // @goto not_found=secret @not-ref owner_secret
}

type Unknown struct {
	store.Repo
	Unavailable
}

func (u *Unknown) blocked() int {
	return u.Save(1) // @goto not_found=Save @not-ref owner_Save
}

func namedResult() (p *store.Repo) {
	p.Save(1) // @goto owner_Save @ref owner_Save
	return
}

type Queue struct {
	Handlers []func() // @def queue_handlers=Handlers
	Index int // @def queue_index=Index
}

type DecoyQueue struct {
	Handlers []func() // @def decoy_handlers=Handlers
	Index int // @def decoy_index=Index
}

func invokeIndexed(q *Queue) {
	q.Handlers[q.Index]() // @goto queue_handlers @ref queue_handlers @goto queue_index @ref queue_index @not-ref decoy_handlers @not-ref decoy_index
}
