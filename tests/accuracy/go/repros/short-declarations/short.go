package shorts

func read() (int, error) { return 1, nil }

func reusedResult() (err error) {
	value, err := read()
	_ = value
	return err
}

func switchInit(v any) int {
	switch v := v.(int); v {
	default:
		return v
	}
}
