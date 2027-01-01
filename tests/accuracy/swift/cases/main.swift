func generic<T: Sender>(_ card: T) -> Int { // @def generic @use sender=Sender
    card.deliver(to: "x") // @use requirement=deliver @use requirementLabel=to
}
func observed() -> Int { // @def observed
    let card = Card() // @use card=Card
    let path = \Card.title // @use card=Card @use title
    return generic(card) + card.extra() + card[keyPath: path].count // @use generic @use extra
}
#if os(Linux) && canImport(Foundation)
let selected = observed() // @def selected @use observed
#else
let inactive = missingBinding // @unknown inactive @unknown missingBinding
#endif
#if canImport(ObjectiveC)
@objc final class Foreign: NSObject { @objc func refresh() {} } // @unknown Foreign
let selector = #selector(Foreign.refresh) // @unknown refresh
#endif
print(selected) // @use selected @outside print
