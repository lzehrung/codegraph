package store;
public class Repo {
  public int save(int x) { return x; } // @def owner_save=save
  public static int make() { return 1; } // @def owner_make=make
  public int count; // @def owner_count=count
}
