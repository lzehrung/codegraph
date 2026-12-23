package varblocks

import "fmt"

var (
	typed  int         // @def blockTyped=typed @coverage blockTyped complete @rename blockTyped safe
	_      = limit     // @ref blockLimit
	first  = later + 1 // @def blockFirst=first @goto blockLater @ref blockLater
	later  = 2         // @def blockLater=later @coverage blockLater complete @rename blockLater safe
	_, max = 0, first  // @goto blockFirst @ref blockFirst
)

func init() {
	var (
		typed = later // @def initTyped=typed @not-ref blockTyped @goto blockLater @ref blockLater
	)
	fmt.Println(typed, max) // @goto initTyped @ref initTyped @not-ref blockTyped
}

func Typed() int { return typed } // @goto blockTyped @ref blockTyped
