package short

import "errors"

var err = errors.New("package") // @def packageErr=err

func helper(x int) int { return x } // @def peerHelper=helper @coverage peerHelper complete
