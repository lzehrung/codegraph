namespace Guard21.App;
public interface IA { int Value { get; } } // @def construction_assignment_argument=Value @coverage construction_assignment_argument partial @rename construction_assignment_argument unsafe
public class B : IA {
  public int Value => 2; // @def construction_assignment_argument_decoy=Value @coverage construction_assignment_argument_decoy partial @rename construction_assignment_argument_decoy unsafe
  public B(int x) {}
}
