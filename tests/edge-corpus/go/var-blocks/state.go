package varblocks

var (
	mode       = "a"  // @def blockMode=mode @coverage blockMode complete @rename blockMode safe
	low, limit = 1, 2 // @def blockLimit=limit @coverage blockLimit complete
)

func Local() string {
	var (
		mode = "local" // @def localMode=mode @coverage localMode complete @not-ref blockMode
	)
	return mode // @goto localMode @ref localMode @not-ref blockMode
}

func Same() string { return mode } // @goto blockMode @ref blockMode
