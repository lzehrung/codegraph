namespace Noise;
public class Other {
  public int Save(int x) => -x; // @def decoy_Save=Save
  public static int Make() => -1; // @def decoy_Make=Make
  public int Count { get; set; } // @def decoy_Count=Count
}
