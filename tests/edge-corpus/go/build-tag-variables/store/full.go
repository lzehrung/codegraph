//go:build !small

package store

// A build uses this file or small.go, so the uses of Mode belong to both declarations.
var (
	Mode = "full" // @def fullMode=Mode @coverage fullMode partial @rename fullMode unsafe
	Size = 4      // @def onlySize=Size @coverage onlySize complete @rename onlySize safe
)

const Limit = 10 // @def fullLimit=Limit @coverage fullLimit partial @rename fullLimit unsafe

func Full() int { return Size } // @goto onlySize @ref onlySize
