namespace Guard12.App;
public class Main {
  private A q;
  int Run(B[] xs) {
    foreach (B q in xs) {
      return q.Save(); // @goto foreach_shadows_field @known-gap missing_foreach_shadows_field observed=not_found
    }
    return 0;
  }
}
