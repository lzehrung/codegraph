package relations

import "testing"

func TestActive(t *testing.T) {
	if got := Exercise(1); got != 5 {
		t.Fatal(got)
	}
}
