class Repo {
  func save() -> Int { return 1 }
}
protocol HasRepo {
  var repo: Repo { get } // @def protocol_property_witness_rename_decoy=repo
}
