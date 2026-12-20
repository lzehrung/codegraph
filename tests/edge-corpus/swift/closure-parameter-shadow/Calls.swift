func hit() {} // @def function=hit

func owner() {
    let typed = { (hit: () -> Void) in // @def typedParameter=hit
        let nested = {
            hit() // @goto typedParameter @ref typedParameter @not-ref function
        }
        nested()
    }
    typed({})
    let inferred: (() -> Void) -> Void = { hit in // @def inferredParameter=hit
        hit() // @goto inferredParameter @not-ref function
    }
    inferred({})
    hit() // @goto function @ref function
}

typealias Action = () -> Void // @def actionType=Action

func typePositions() {
    let callback = { (Action: Action) -> Action in
        let result: Action = // @goto actionType @ref actionType
            Action // @not-ref actionType
        return result
    }
    _ = callback({})
}

func run(_ action: (() -> Void) -> Void) {
    action({})
}

func trailing() {
    run { hit in // @def trailingParameter=hit
        hit() // @goto trailingParameter @not-ref function
    }
    hit() // @goto function
}
