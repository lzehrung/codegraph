<?php
namespace Guard24\App;
function run(A $p) {
  $p = new B();
  return $p->save(); // @goto param_reassigned_to_other
}
