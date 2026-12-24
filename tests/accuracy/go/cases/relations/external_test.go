package relations_test

import (
	"testing"

	"example.test/go-truth/relations"
)

func TestExternal(t *testing.T) {
	if got := relations.Exercise("x"); got != 1+relations.Active {
		t.Fatal(got)
	}
}
