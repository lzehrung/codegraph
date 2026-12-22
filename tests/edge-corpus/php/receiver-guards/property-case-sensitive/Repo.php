<?php
namespace Guard26\App;
class A {
  public function save() { return 1; } // @def property_case_sensitive_decoy=save
}
class B {
  public function save() { return 2; } // @def property_case_sensitive=save
}
