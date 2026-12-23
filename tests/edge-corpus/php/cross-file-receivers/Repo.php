<?php
namespace Store;
class Repo {
  public int $count = 0; // @def owner_count=count
  public function save(int $x) { return $x; } // @def owner_save=save
  public static function make() { return 1; } // @def owner_make=make
}
class Base { protected Repo $inherited; }
