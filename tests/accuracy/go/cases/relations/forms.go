package relations

import "time"

type Runner interface{ Run() int }

type Inner struct {
	Count int `json:"Count"`
}

func (i *Inner) Run() int { return i.Count }

type Middle struct{ *Inner }
type Outer struct{ Middle }

func Exercise(value any) int {
	item := Outer{Middle: Middle{Inner: &Inner{Count: 4}}}
	var runner Runner = item
	var timer time.Timer
	_ = timer.C
	goto Next
Next:
	switch named := value.(type) {
	case int:
		return named + item.Count
	case string:
		return len(named) + Active
	default:
		return runner.Run()
	}
}
