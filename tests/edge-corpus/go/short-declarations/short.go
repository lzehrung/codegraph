package short

func read() (int, error) { return 1, nil }

func namedResult() (total int, err error) { // @def resultErr=err @coverage resultErr complete @rename resultErr safe
	value, err := read() // @goto resultErr=err @ref resultErr @not-ref packageErr
	if err != nil { // @goto resultErr=err @ref resultErr
		return 0, err // @goto resultErr=err @ref resultErr
	}
	total += value
	return total, err // @goto resultErr=err @ref resultErr @rename resultErr safe
}

func sameBlock() error {
	a, err := read() // @def blockErr=err @coverage blockErr complete
	b, err := read() // @goto blockErr=err @ref blockErr @rename blockErr safe
	_ = a + b
	return err // @goto blockErr=err @ref blockErr @not-ref packageErr
}

func reusedParameter(input int) int { // @def paramInput=input @coverage paramInput complete
	extra, input := 1, // @goto paramInput=input @ref paramInput
		input // @goto paramInput=input @ref paramInput
	_ = extra
	return input // @goto paramInput=input @ref paramInput @rename paramInput safe
}

type server struct{ name string }

func (s *server) clone() *server { return &server{name: s.name} }

func (s *server) reuse() { // @def receiver=s @coverage receiver complete
	s, ok := // @goto receiver=s @ref receiver
		s.clone(), true // @goto receiver=s @ref receiver
	_ = ok
	_ = s.name // @goto receiver=s @ref receiver
}

func innerBlocks() error {
	_, err := read() // @def bodyErr=err @coverage bodyErr complete
	if true {
		_, err := read() // @def ifErr=err @coverage ifErr complete @not-ref bodyErr
		_ = err // @goto ifErr=err @ref ifErr @not-ref bodyErr
	}
	if _, err := read(); // @def initErr=err @not-ref bodyErr
	err != nil { // @goto initErr=err @ref initErr @not-ref bodyErr
		_, err := read() // @def initBodyErr=err @not-ref initErr
		_ = err // @goto initBodyErr=err @ref initBodyErr
	}
	for i := 0; i < 1; i++ {
		_, err := read() // @def forErr=err @not-ref bodyErr
		_ = err // @goto forErr=err @ref forErr
	}
	switch {
	default:
		_, err := read() // @def caseErr=err @not-ref bodyErr
		_ = err // @goto caseErr=err @ref caseErr
	}
	func() {
		_, err := read() // @def literalErr=err @not-ref bodyErr
		_ = err // @goto literalErr=err @ref literalErr
	}()
	return err // @goto bodyErr=err @ref bodyErr @not-ref ifErr
}

func closureParameter(err error) { // @def outerParam=err
	go func(err error) { // @def closureParam=err @coverage closureParam complete
		x, err := read() // @goto closureParam=err @ref closureParam @not-ref outerParam
		_, _ = x, err // @goto closureParam=err @ref closureParam
	}(err) // @goto outerParam=err @ref outerParam @not-ref closureParam
}

func received(ch chan int) {
	select {
	case v, ok := <-ch: // @def clauseV=v @coverage clauseV complete
		v, err := read() // @goto clauseV=v @ref clauseV
		_, _, _ = v, ok, err // @goto clauseV=v @ref clauseV
	}
}

func convert(text string) (string, error) { return text, nil }

func typeSwitch(value any) {
	switch x := value.(type) { // @def alias=x @coverage alias partial
	case string:
		x, err := // @goto alias=x @ref alias
			convert(x) // @goto alias=x @ref alias
		_, _ = x, err // @goto alias=x @ref alias
	}
}

func compute(x int) int { return x } // @def outerCompute=compute @coverage outerCompute complete

func selfCall(x int) int {
	compute := // @def localCompute=compute @coverage localCompute complete
		compute(x) // @goto outerCompute=compute @ref outerCompute @not-ref localCompute @rename outerCompute safe
	return compute // @goto localCompute=compute @ref localCompute @not-ref outerCompute
}

func peerCall(x int) int {
	helper := // @def localHelper=helper
		helper(x) // @goto peerHelper=helper @ref peerHelper @not-ref localHelper
	return helper // @goto localHelper=helper @ref localHelper @not-ref peerHelper
}

func walk() int { return 2 } // @def outerWalk=walk

func literal() int {
	walk := func() int { // @def localWalk=walk
		return walk() // @goto outerWalk=walk @ref outerWalk @not-ref localWalk
	}
	return walk() // @goto localWalk=walk @ref localWalk @not-ref outerWalk
}

var path = "p" // @def packagePath=path @coverage packagePath complete

const limit = 3 // @def packageLimit=limit

func initializers() {
	var path = // @def localPath=path
		path // @goto packagePath=path @ref packagePath @not-ref localPath
	const limit = // @def localLimit=limit
		limit + 1 // @goto packageLimit=limit @ref packageLimit @not-ref localLimit
	_, _ = path, limit // @goto localPath=path @ref localPath @goto localLimit=limit @ref localLimit
}
