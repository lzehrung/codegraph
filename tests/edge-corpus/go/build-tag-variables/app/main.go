package app

import "tagvars/store"

func Name() string { return store.Mode } // @goto fullMode

func Total() int { return store.Size + store.Limit } // @goto onlySize @goto fullLimit @ref onlySize
