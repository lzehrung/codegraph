package main

import wire "ex.com/m/store"

type Main struct {
	repo *wire.Repo
	wire.Repo
}

type Alias = wire.Repo

type ShadowType struct{}

func (ShadowType) Save(x int) int { return x } // @def shadowed_Save=Save
