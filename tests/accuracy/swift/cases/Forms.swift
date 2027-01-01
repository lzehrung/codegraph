infix operator <+>
func <+>(_ lhs: Int, _ rhs: Int) -> Int { lhs + rhs }
func compute(_ value: Int) -> Int { value <+> 1 }
func compute(_ value: String) -> Int { value.count }
func select() -> Int { compute(10) }

@resultBuilder struct NumberBuilder {
    static func buildBlock(_ field: Int) -> Int { field }
}
func draw(@NumberBuilder _ body: () -> Int) -> Int { body() }
func show() -> Int { draw { select() } }

class Root { func send() -> Int { 7 } }
class Leaf: Root { override func send() -> Int { super.send() } }
func use(_ host: Root) -> Int { host.send() }
