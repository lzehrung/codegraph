<?php
namespace Memory;
const ONE_MB = 3; // @def outer=ONE_MB
function accept($n) { return $n; }
class A {
  private const ONE_MB = 1; // @def own=ONE_MB
  function f() { return accept(ONE_MB); } // @goto outer
  function g() { return accept(self::ONE_MB); } // @goto own
}
class B { const ONE_MB = 2; } // @def decoy=ONE_MB
