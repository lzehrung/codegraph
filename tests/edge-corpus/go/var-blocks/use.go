package varblocks

func Read() (string, int) {
	other := low + limit // @goto blockLimit @ref blockLimit
	return mode, other   // @goto blockMode @ref blockMode
}

func Param(mode string) string {
	return mode // @not-ref blockMode
}
