package scopes

func a() error { return nil }

func shadow(ok bool) {
	err := a() // @def outer_err=err @coverage outer_err complete
	if err := a(); ok { // @def inner_err=err @coverage inner_err complete @not-ref outer_err
		_ = err // @goto inner_err @ref inner_err @not-ref outer_err
	}
	_ = err // @goto outer_err @ref outer_err @not-ref inner_err
}

func assignRange(m map[string]int) {
	var k string // @def range_k=k @coverage range_k complete
	for k = range m { // @goto range_k @ref range_k
	}
	_ = k // @goto range_k @ref range_k
}

func cases() {
	switch {
	case true:
		x := 1 // @def case_a=x @coverage case_a complete
		_ = x // @goto case_a @ref case_a
	default:
		x := 2 // @def case_b=x @coverage case_b complete
		_ = x // @goto case_b @ref case_b @not-ref case_a
	}
}
