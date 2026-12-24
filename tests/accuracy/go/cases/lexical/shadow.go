package lexical

func compute(x int) int { return x + 1 }

func initShadow(x int) int {
	compute := compute(x)
	return compute
}

type Token struct{ Count int }

func parameterShadow(Token *Token) *Token {
	Token.Count++
	return Token
}
