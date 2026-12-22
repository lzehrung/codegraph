namespace Store;
public class Repo {
  public int Save(int x) => x; // @def owner_Save=Save
  public static int Make() => 1; // @def owner_Make=Make
  public int Count { get; set; } // @def owner_Count=Count
}
public class Base { protected Repo inherited; }
