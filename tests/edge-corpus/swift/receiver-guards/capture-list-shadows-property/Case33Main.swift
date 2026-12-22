class Main33 {
  let repo: A33 = A33()
  func run(other: B33) -> Int {
    let f = { [repo = other] in repo.save() } // @goto capture_list_shadows_property
    return f()
  }
}
