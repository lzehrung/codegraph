package sample

var next = 1

func f(old int) int { return old + next }

type box struct {
	Left  int
	Right int
}

func (box) Width() int { return 1 }
