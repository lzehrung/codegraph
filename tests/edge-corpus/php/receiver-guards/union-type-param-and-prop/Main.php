<?php
namespace Guard27\App;
function run(A|B $p) {
  // Union type `A|B` does not prove a single owner for `$p->save()`.
  return $p->save(); // @goto not_found=save
}
