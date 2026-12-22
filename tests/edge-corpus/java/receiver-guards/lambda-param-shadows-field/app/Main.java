package guard3.app;
import java.util.List;
public class Main {
  private A p;
  void run(List<B> xs) {
    // Lambda parameter `p` shadows field `A p`; without generic type inference its owner is unproven (`not_found`), never `A.save`.
    xs.forEach(p -> p.save()); // @goto not_found=save
  }
}
