<?php
namespace Guard27\App;
class A {
  public function save() { return 1; } // @def union_type_param_and_prop_forbidden1=save
}
class B {
  public function save() { return 2; } // @def union_type_param_and_prop_forbidden2=save
}
