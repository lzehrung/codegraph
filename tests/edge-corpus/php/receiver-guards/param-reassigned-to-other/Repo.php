<?php
namespace Guard24\App;
class A {
  public function save() { return 1; } // @def param_reassigned_to_other_forbidden1=save @def param_reassigned_to_other_decoy=save
}
class B {
  public function save() { return 2; } // @def param_reassigned_to_other=save
}
