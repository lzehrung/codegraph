func makeB() -> B31? { return nil }
class Main31 {
  let repo: A31 = A31()
  func run() -> Int {
    guard let repo = makeB() else { return 0 }
    // `guard let repo` shadows `self.repo: A` with `B`, never `A.save`.
    return repo.save() // @goto not_found=save
  }
}
