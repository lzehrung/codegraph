namespace Guard12.App;
public class Main {
  private A q;
  int Run(B[] xs) {
    foreach (B q in xs) {
      return q.Save(); // @goto foreach_shadows_field
    }
    return 0;
  }
}
