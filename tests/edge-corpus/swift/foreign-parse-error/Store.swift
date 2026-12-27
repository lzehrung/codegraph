class Store {
    func save() -> String { return "saved" } // @def save=save @coverage save complete @known-gap foreign_parse_error_partial observed=partial
}

class Draft {
    func save() -> String { return "draft" } // @def decoy=save
}

func run() -> String {
    let store = Store()
    return store.save() // @goto save @ref save @not-ref decoy
}
