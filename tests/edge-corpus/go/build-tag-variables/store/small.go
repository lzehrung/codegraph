//go:build small

package store

var Mode = "small" // @def smallMode=Mode @coverage smallMode partial @rename smallMode unsafe

const Limit = 1 // @def smallLimit=Limit @coverage smallLimit partial @rename smallLimit unsafe

func Small() int {
	Size := 1   // @not-ref onlySize
	return Size // @not-ref onlySize
}
