<?php
namespace App;
class Main { // @rename promoted_param_named_arg_rename unsafe
  public function __construct(private Repo $prom) {} // @def promoted_param_named_arg_rename=prom @coverage promoted_param_named_arg_rename partial @known-gap wrong_promoted_param_named_arg_rename_coverage observed=complete
  function run() { return $this->prom->save(); }
}
function make(Repo $r) {
  return new Main(prom: $r); // @ref promoted_param_named_arg_rename @known-gap missing_promoted_param_named_arg_rename_ref observed=none
}

class Decoy { public function __construct(private Repo $prom) {} } // @def promoted_param_named_arg_rename_decoy=prom
