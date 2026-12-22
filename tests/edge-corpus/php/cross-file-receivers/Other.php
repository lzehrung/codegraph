<?php
namespace Noise;
class Other {
  public function save(int $x) { return -$x; } // @def decoy_save=save
  public static function make() { return -1; } // @def decoy_make=make
  public int $count = 1; // @def decoy_count=count
}
