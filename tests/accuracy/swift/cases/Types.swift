protocol Sender { // @def sender=Sender
    func deliver(to recipient: String) -> Int // @def requirement=deliver @def requirementLabel=to
}
extension Sender { // @use sender=Sender
    func deliver(to recipient: String) -> Int { recipient.count } // @def defaultMethod=deliver
}
@propertyWrapper struct Wrapped<Value> { // @def wrapped=Wrapped
    var wrappedValue: Value
    var projectedValue: Value { wrappedValue }
}
struct Card: Sender { // @def card=Card @use sender=Sender
    @Wrapped var title = "card" // @use wrapped=Wrapped @def title
    func deliver(to recipient: String) -> Int { // @def method=deliver @def externalLabel=to @def internalLabel=recipient
        recipient.count + self.title.count // @use internalLabel=recipient @use title
    }
    func score() -> Int { // @def score
        let title = "local" // @def local=title
        let length = deliver(to: title) // @use method=deliver @use externalLabel=to @use local=title
        return length + $title.count + _title.wrappedValue.count // @use title=$title @use title=_title
    }
}
extension Card { // @use card=Card
    func extra() -> Int { score() } // @def extra @use score
}
struct Decoy { func deliver(to recipient: String) -> Int { 0 } }
