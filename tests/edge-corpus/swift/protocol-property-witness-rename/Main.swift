class Main: HasRepo {
  var repo: Repo = Repo() // @def protocol_property_witness_rename=repo
} // @rename protocol_property_witness_rename unsafe
func use(h: HasRepo, m: Main) -> Int {
  return h.repo.save() + m.repo.save()
}
