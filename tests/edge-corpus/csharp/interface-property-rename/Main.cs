namespace App;
public class Main {
  int Run(IHolder h, Holder c) => h.Repo.Save() + c.Repo.Save();
}
