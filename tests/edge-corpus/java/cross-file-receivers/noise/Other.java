package noise;
class Other {
  int save(int x) { return -x; } // @def decoy_save=save
  static int make() { return -1; } // @def decoy_make=make
  int count; // @def decoy_count=count
}
