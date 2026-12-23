class Main30 {
  var q: A30 = A30()
  func run(xs: [B30]) -> Int {
    for q in xs {
      // Loop binding `q` shadows `self.q: A`; without generic element inference it is `not_found`, never `A.save`.
      return q.save() // @goto not_found=save
    }
    return 0
  }
}
