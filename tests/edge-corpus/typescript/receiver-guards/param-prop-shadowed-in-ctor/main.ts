import { A } from "./a";
import { B } from "./b";
export class Main {
  constructor(private repo: A) {
    {
      const repo: B = new B();
      repo.save(); // @goto param_prop_shadowed_in_ctor
      this.repo.save(); // @goto param_prop_shadowed_in_ctor_decoy
    }
  }
}
