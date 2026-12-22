<?php
namespace Guard25\App;
function makeOther() { return null; }
function run(A $p) {
  $p = makeOther();
  // PHP parameter type hints are checked only on entry; after `$p = makeOther()`, `$p`'s type is unproven (`not_found`), never `A::save`.
  return $p->save(); // @goto not_found=save
}
