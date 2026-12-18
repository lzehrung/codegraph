package persistent

var value = 1 // @def globalValue=value

type mapNode struct {
	key   any // @def fieldKey=key @coverage fieldKey complete
	value any // @def fieldValue=value
	len   int // @def fieldLen=len
}

func newNode(
	key int, // @def outerKey=key
	release func(key, value any), // @def callbackKey=key @goto callbackKey @def callbackValue=value @goto callbackValue @not-ref fieldKey @not-ref fieldValue @not-ref outerKey @not-ref globalValue
) mapNode {
	release(key, value) // @ref outerKey @goto outerKey @ref globalValue @goto globalValue @not-ref fieldValue
	return mapNode{}
}

func inspect(node mapNode, values []int) int {
	_ = node.key // @ref fieldKey @goto fieldKey
	return len(values) // @not-ref fieldLen
}
