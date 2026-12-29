package service

type Task struct{}

func (task *Task) Run(value int) int { return value }
func Free() int { return 1 }
