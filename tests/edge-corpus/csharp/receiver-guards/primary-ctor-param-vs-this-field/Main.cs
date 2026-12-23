namespace Guard13.App;
public class Main(A repo) : Base {
  int Run() => this.repo.Save(); // @goto primary_ctor_param_vs_this_field
}
