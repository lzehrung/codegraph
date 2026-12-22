<?php
namespace App;
use Store\Base;
use Store\Repo;
class Main extends Base {
  private Repo $repo;
  public function __construct(private Repo $prom) { $this->repo = $prom; $this->inherited = $prom; }
  function a(Repo $p) { return $p->save(1); } // @goto owner_save
  function b() { return $this->repo->save(1); } // @goto owner_save @known-gap missing_cross_this_field observed=not_found
  function b2() { return $this->prom->save(1); } // @goto owner_save @known-gap missing_cross_ctor_prop observed=not_found
  function e() { $l = new Repo(); return $l->save(1); } // @goto owner_save
  function f() { return Repo::make(); } // @goto owner_make
  function g(Repo $p) { return $p->count; } // @goto owner_count
  function h() { return $this->inherited->save(1); } // @goto owner_save @known-gap missing_cross_inherited_field observed=not_found
}
