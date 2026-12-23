namespace Guard21.App;
public class Main {
  public void Run(IA seed) {
    var local = seed;
    local = new B(local.Value); // @goto not_found=Value @not-ref construction_assignment_argument @not-ref construction_assignment_argument_decoy
  }
  public void Typed(IA seed) {
    IA typed = seed;
    typed = new B(typed.Value); // @goto construction_assignment_argument=Value @not-ref construction_assignment_argument_decoy
  }
}
