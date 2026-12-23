class Main: Base {
  private let repo: Repo
  init(r: Repo) { self.repo = r }
  func a(p: Repo) -> Int { return p.save(1) } // @goto owner_save
  func b() -> Int { return self.repo.save(1) } // @goto owner_save @known-gap missing_cross_this_field observed=not_found
  func c() -> Int { return repo.save(1) } // @goto owner_save
  func d() -> Int { let l: Repo = get(); return l.save(1) } // @goto owner_save
  func e() -> Int { let l = Repo(); return l.save(1) } // @goto owner_save
  func f() -> Int { return Repo.make() } // @goto owner_make
  func g(p: Repo) -> Int { return p.count } // @goto owner_count
  func h() -> Int { return inherited.save(1) } // @goto owner_save @known-gap missing_cross_inherited_field observed=not_found
  func i(rs: [Repo]) { for q: Repo in rs { q.save(1) } } // @goto owner_save @known-gap missing_cross_loop observed=not_found
  func get() -> Repo { return Repo() }
}
